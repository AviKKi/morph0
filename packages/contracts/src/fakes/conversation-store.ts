import { MAX_TITLE_LENGTH, UNTITLED, upgradeEntry } from "../conversations";
import type { ConversationEntry, ConversationHistory, ConversationMeta, ConversationStore } from "../conversations";
import type { ConversationStoreWorld } from "../contract/conversation-store";
import type { ModelChoice } from "../turn";

export type FakeConversationBacking = {
  metas: Map<string, ConversationMeta & { renamed: boolean }>;
  entries: Map<string, string[]>;
  lastChoice: ModelChoice | null;
  clock: number;
  ids: number;
};

/** In-memory ConversationStore. Entries are kept as JSON text, so they round-trip as a file would. */
export class FakeConversationStore implements ConversationStore {
  static backing(): FakeConversationBacking {
    return { metas: new Map(), entries: new Map(), lastChoice: null, clock: 0, ids: 0 };
  }

  constructor(
    private readonly defaultChoice: ModelChoice,
    readonly storage: FakeConversationBacking = FakeConversationStore.backing(),
  ) {}

  async list() {
    return [...this.storage.metas.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(publicMeta);
  }

  async create(options: { app?: string | null } = {}) {
    const now = this.tick();
    const id = `c-${now.toString(36)}-${++this.storage.ids}`;
    const meta = { id, title: UNTITLED, createdAt: now, updatedAt: now, app: options.app ?? null, choice: await this.lastChoice(), turnInFlight: false, renamed: false };
    this.storage.metas.set(id, meta);
    this.storage.entries.set(id, []);
    return publicMeta(meta);
  }

  async get(id: string) {
    return publicMeta(this.meta(id));
  }

  async append(id: string, entries: readonly ConversationEntry[]) {
    const meta = this.meta(id);
    const log = this.storage.entries.get(id)!;
    for (const entry of entries) {
      log.push(JSON.stringify(entry));
      if (!meta.renamed && meta.title === UNTITLED && entry.type === "user") {
        meta.title = titleFrom(entry.input.text);
        if (meta.title === UNTITLED && entry.attachments?.[0]) meta.title = titleFrom(entry.attachments[0].displayName);
      }
    }
    meta.updatedAt = this.tick();
  }

  async read(id: string) {
    this.meta(id);
    return this.storage.entries.get(id)!.map((line) => upgradeEntry(JSON.parse(line)));
  }

  async truncate(id: string, count: number) {
    this.meta(id);
    this.storage.entries.get(id)!.length = Math.min(count, this.storage.entries.get(id)!.length);
  }

  async rename(id: string, title: string) {
    const meta = this.meta(id);
    meta.title = title;
    meta.renamed = true;
    meta.updatedAt = this.tick();
  }

  async delete(id: string) {
    this.meta(id);
    this.storage.metas.delete(id);
    this.storage.entries.delete(id);
  }

  async setChoice(id: string, choice: ModelChoice) {
    this.meta(id).choice = { ...choice };
    this.storage.lastChoice = { ...choice };
  }

  async lastChoice() {
    return { ...(this.storage.lastChoice ?? this.defaultChoice) };
  }

  async setTurnInFlight(id: string, inFlight: boolean, history?: ConversationHistory) {
    const meta = this.meta(id);
    meta.turnInFlight = inFlight;
    if (history) meta.history = { ...history };
  }

  private meta(id: string) {
    const meta = this.storage.metas.get(id);
    if (!meta) throw new Error(`No Conversation ${id}`);
    return meta;
  }

  /** Now, but strictly after every earlier timestamp, so ordering never ties. */
  private tick() {
    this.storage.clock = Math.max(Date.now(), this.storage.clock + 1);
    return this.storage.clock;
  }
}

export function fakeConversationStoreWorld(defaultChoice: ModelChoice = { model: "gpt-6-luna", effort: "medium" }): ConversationStoreWorld {
  const backing = FakeConversationStore.backing();
  return { open: () => new FakeConversationStore(defaultChoice, backing), defaultChoice };
}

function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line === "") return UNTITLED;
  const chars = [...line];
  return chars.length <= MAX_TITLE_LENGTH ? line : chars.slice(0, MAX_TITLE_LENGTH - 1).join("") + "…";
}

function publicMeta({ renamed: _, ...meta }: ConversationMeta & { renamed: boolean }): ConversationMeta {
  return JSON.parse(JSON.stringify(meta)) as ConversationMeta;
}
