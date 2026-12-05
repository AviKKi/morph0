// Conversations on disk (#24), in the Host's private storage (Android backup is off):
//
//   conversations/index.json     every Conversation's meta (title, times, linked Mini App, model choice) and
//                                the last model choice, replaced atomically on each change
//   conversations/<id>.jsonl     the Conversation's log: one ConversationEntry per line, appended only
//                                (truncate, for edit-and-resend, is the one rewrite)
//
// A log is the truth for messages; the index is what the drawer lists. A crash can tear a log's last line
// (dropped on read, and cut off before this process first appends to that log) or leave the index one
// change behind its log (a title or time not yet updated). Every operation runs in order, one at a time,
// so concurrent writers never lose an index change.
import { MAX_TITLE_LENGTH, UNTITLED, upgradeEntry } from "@morph0/contracts";
import type { ConversationEntry, ConversationMeta, ConversationStore, HostFiles, ModelChoice } from "@morph0/contracts";

export const CONVERSATIONS_DIR = "conversations";
/** The index of every Conversation. */
export const CONVERSATION_INDEX = `${CONVERSATIONS_DIR}/index.json`;
/** Ids this store makes: base36 time, a dash, base36 random. Checked before an id becomes a path. */
const ID = /^[a-z0-9]+-[a-z0-9]+$/;

/** A Conversation's log. */
export function conversationLog(id: string): string {
  return `${CONVERSATIONS_DIR}/${id}.jsonl`;
}

export type ConversationStoreOptions = {
  /** What a Conversation gets before any choice was made. */
  defaultChoice: ModelChoice;
  now?: () => number;
  /**
   * After a Conversation is deleted: removes what is kept outside its log (its attachments). A failure is
   * only warned about; the startup prune catches what it left.
   */
  onDelete?: (id: string) => Promise<void>;
};

type Indexed = ConversationMeta & { renamed: boolean };
type Index = { version: 1; lastChoice: ModelChoice | null; conversations: Indexed[] };

export function createConversationStore(files: HostFiles, options: ConversationStoreOptions): ConversationStore {
  const now = options.now ?? Date.now;
  let index: Index | null = null;
  let clock = 0;
  /** Logs whose tail this process has checked for a torn line before appending. */
  const clean = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();

  /** Runs `op` after every operation before it, whether or not they failed. */
  function serial<T>(op: () => Promise<T>): Promise<T> {
    const result = queue.then(op);
    queue = result.catch(() => {});
    return result;
  }

  async function load(): Promise<Index> {
    if (index) return index;
    const text = await files.read(CONVERSATION_INDEX);
    index = text === null ? { version: 1, lastChoice: null, conversations: [] } : (JSON.parse(text) as Index);
    for (const c of index.conversations) clock = Math.max(clock, c.createdAt, c.updatedAt);
    return index;
  }

  async function save(next: Index) {
    await files.write(CONVERSATION_INDEX, JSON.stringify(next));
    index = next;
  }

  /** Now, but strictly after every earlier timestamp, so ordering never ties. */
  function tick() {
    clock = Math.max(now(), clock + 1);
    return clock;
  }

  async function find(id: string): Promise<{ index: Index; meta: Indexed }> {
    const current = await load();
    const meta = ID.test(id) ? current.conversations.find((c) => c.id === id) : undefined;
    if (!meta) throw new Error(`No Conversation ${id}`);
    return { index: current, meta };
  }

  /** Writes the index with one Conversation's meta changed. */
  async function update(id: string, change: (meta: Indexed) => Partial<Indexed>, extra: Partial<Index> = {}) {
    const { index: current, meta } = await find(id);
    const changed = { ...meta, ...change(meta) };
    await save({ ...current, ...extra, conversations: current.conversations.map((c) => (c.id === id ? changed : c)) });
  }

  /** The log's complete lines, and where its complete part ends (a torn last line starts there). */
  async function readLog(id: string): Promise<{ entries: ConversationEntry[]; text: string; end: number }> {
    const text = (await files.read(conversationLog(id))) ?? "";
    const entries: ConversationEntry[] = [];
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      // A last line without its newline is torn: the write that made it never finished.
      if (newline === -1) break;
      const line = text.slice(start, newline);
      if (line !== "") {
        try {
          entries.push(upgradeEntry(JSON.parse(line)));
        } catch (error) {
          // A whole last line that isn't JSON is torn too; any other line must be whole.
          if (newline === text.length - 1) break;
          throw new Error(`Conversation ${id} is damaged at byte ${start}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      start = newline + 1;
    }
    return { entries, text, end: start };
  }

  return {
    list: () => serial(async () => [...(await load()).conversations].sort((a, b) => b.updatedAt - a.updatedAt).map(publicMeta)),

    create: (opts = {}) =>
      serial(async () => {
        const current = await load();
        const at = tick();
        const meta: Indexed = {
          id: `${at.toString(36)}-${Math.random().toString(36).slice(2, 8) || "0"}`,
          title: UNTITLED,
          createdAt: at,
          updatedAt: at,
          app: opts.app ?? null,
          choice: { ...(current.lastChoice ?? options.defaultChoice) },
          turnInFlight: false,
          renamed: false,
        };
        await save({ ...current, conversations: [...current.conversations, meta] });
        return publicMeta(meta);
      }),

    get: (id) => serial(async () => publicMeta((await find(id)).meta)),

    append: (id, entries) =>
      serial(async () => {
        await find(id);
        const log = conversationLog(id);
        /** What the log held before, when this process hasn't looked at it yet. */
        let before: ConversationEntry[] = [];
        if (!clean.has(id)) {
          const { entries: earlier, text, end } = await readLog(id);
          if (end < text.length) await files.write(log, text.slice(0, end));
          clean.add(id);
          before = earlier;
        }
        if (entries.length > 0) await files.append(log, entries.map((e) => JSON.stringify(e) + "\n").join(""));
        // Usually the first user message is in this batch; after a crash between log and index, it's in the log.
        const firstUser = [...before, ...entries].find((e) => e.type === "user");
        await update(id, (meta) => ({
          updatedAt: tick(),
          ...(!meta.renamed && meta.title === UNTITLED && firstUser ? { title: titleOf(firstUser) } : {}),
        }));
      }),

    read: (id) =>
      serial(async () => {
        await find(id);
        return (await readLog(id)).entries;
      }),

    truncate: (id, count) =>
      serial(async () => {
        await find(id);
        const { entries } = await readLog(id);
        await files.write(conversationLog(id), entries.slice(0, Math.max(0, count)).map((e) => JSON.stringify(e) + "\n").join(""));
        clean.add(id);
        await update(id, () => ({ updatedAt: tick() }));
      }),

    rename: (id, title) => serial(() => update(id, () => ({ title, renamed: true, updatedAt: tick() }))),

    delete: (id) =>
      serial(async () => {
        const { index: current } = await find(id);
        await save({ ...current, conversations: current.conversations.filter((c) => c.id !== id) });
        clean.delete(id);
        await files.remove(conversationLog(id));
        try {
          await options.onDelete?.(id);
        } catch (error) {
          console.warn(`Couldn't remove what Conversation ${id} kept beside its log: ${error instanceof Error ? error.message : String(error)}`);
        }
      }),

    setChoice: (id, choice) => serial(() => update(id, () => ({ choice: { ...choice } }), { lastChoice: { ...choice } })),

    lastChoice: () => serial(async () => ({ ...((await load()).lastChoice ?? options.defaultChoice) })),

    setTurnInFlight: (id, inFlight, history) => serial(() => update(id, () => ({
      turnInFlight: inFlight,
      ...(history && { history: { ...history } }),
    }))),
  };
}

/** A title from a first message: its text, or (none) its first attachment's name. */
function titleOf(entry: ConversationEntry): string {
  if (entry.type !== "user") return UNTITLED;
  const title = titleFrom(entry.input.text);
  return title === UNTITLED && entry.attachments?.[0] ? titleFrom(entry.attachments[0].displayName) : title;
}

/** A title from a first message: on one line, cut to MAX_TITLE_LENGTH characters with "…". */
function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line === "") return UNTITLED;
  const chars = [...line];
  return chars.length <= MAX_TITLE_LENGTH ? line : chars.slice(0, MAX_TITLE_LENGTH - 1).join("") + "…";
}

function publicMeta({ renamed: _, ...meta }: Indexed): ConversationMeta {
  return { ...meta, choice: { ...meta.choice }, ...(meta.history && { history: { ...meta.history } }) };
}
