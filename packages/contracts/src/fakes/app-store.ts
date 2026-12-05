import { APP_ID, AppStoreError, CAPABILITIES, ENTRY_FILE, ICON_COLOR, MAX_APP_ID_LENGTH, MAX_FILES, MAX_SOURCE_BYTES, SOURCE_PATH, STARTER_APP_TSX } from "../apps";
import type { AppInfo, AppInfoPatch, AppStore, AppSummary, NewApp, ReleaseLock, Version } from "../apps";
import type { AppStoreWorld } from "../contract/app-store";
import type { MiniAppDataUpdate } from "../tools";

type AppRecord = {
  info: AppInfo;
  stable: Map<string, string> | null;
  draft: Map<string, string> | null;
  data: Map<string, string>;
  draftData: Map<string, string> | null;
  logs: { stable: string[]; draft: string[] };
};

export type FakeAppStoreBacking = Map<string, AppRecord>;

/**
 * In-memory AppStore. Stores over one `backing` share it (a restart); edit locks belong to one store
 * object, as they belong to one process. `writeData` plays the Bridge writing a Mini App's storage.
 */
export class FakeAppStore implements AppStore {
  static backing(): FakeAppStoreBacking {
    return new Map();
  }

  private locks = new Map<string, string>();

  constructor(readonly storage: FakeAppStoreBacking = FakeAppStore.backing()) {}

  async list() {
    return [...this.storage.keys()].sort().map((id) => this.summary(id));
  }

  async get(id: string) {
    return this.summary(id);
  }

  async create(app: NewApp) {
    checkInfo(app);
    const id = this.freeId(app.name);
    this.storage.set(id, {
      info: { id, ...clone(app) },
      stable: null,
      draft: new Map([[ENTRY_FILE, STARTER_APP_TSX]]),
      data: new Map(),
      draftData: new Map(),
      logs: { stable: [], draft: [] },
    });
    return this.summary(id);
  }

  async updateInfo(id: string, patch: AppInfoPatch) {
    const record = this.record(id);
    const { id: _ignored, ...rest } = patch as AppInfoPatch & { id?: string };
    const next = { ...record.info, ...clone(rest), id };
    checkInfo(next);
    record.info = next;
    return clone(next);
  }

  async listFiles(id: string, version: Version) {
    return [...this.files(id, version).keys()].sort();
  }

  async readFile(id: string, version: Version, path: string) {
    const content = this.files(id, version).get(path);
    if (content === undefined) throw new AppStoreError("file_not_found", `${path} does not exist in the ${version} of ${id}`);
    return content;
  }

  async writeFile(id: string, path: string, content: string) {
    const record = this.record(id);
    if (!SOURCE_PATH.test(path)) throw new AppStoreError("invalid_path", `${JSON.stringify(path)} is not a source path: use relative .ts/.tsx paths like components/Chart.tsx`);
    const draft = new Map(record.draft ?? record.stable ?? []);
    draft.set(path, content);
    if (draft.size > MAX_FILES) throw new AppStoreError("too_many_files", `A Mini App has at most ${MAX_FILES} files`);
    const bytes = [...draft.values()].reduce((n, text) => n + utf8Length(text), 0);
    if (bytes > MAX_SOURCE_BYTES) throw new AppStoreError("too_large", `A Mini App has at most ${MAX_SOURCE_BYTES} bytes of source`);
    this.startDraft(record);
    record.draft = draft;
  }

  async deleteFile(id: string, path: string) {
    const record = this.record(id);
    if (path === ENTRY_FILE) throw new AppStoreError("entry_required", `${ENTRY_FILE} is the entry and can't be deleted`);
    const files = record.draft ?? record.stable;
    if (!files?.has(path)) throw new AppStoreError("file_not_found", `${path} does not exist in the draft of ${id}`);
    this.startDraft(record);
    record.draft!.delete(path);
  }

  async keep(id: string) {
    const record = this.withDraft(id);
    record.stable = record.draft;
    record.draft = null;
    record.draftData = null;
  }

  async discard(id: string) {
    const record = this.withDraft(id);
    if (!record.stable) {
      this.storage.delete(id);
      return;
    }
    record.draft = null;
    record.draftData = null;
  }

  async resetDraftData(id: string) {
    const record = this.withDraft(id);
    record.draftData = new Map(record.data);
  }

  async deleteApp(id: string) {
    this.record(id);
    this.storage.delete(id);
    this.locks.delete(id);
  }

  async readData(id: string, version: Version, key?: string) {
    const data = this.dataOf(id, version);
    const entries = key === undefined ? [...data] : data.has(key) ? [[key, data.get(key)!] as const] : [];
    return Object.fromEntries(entries);
  }

  async readLogs(id: string, version: Version, lines = 200) {
    const log = this.record(id).logs[version];
    return log.slice(Math.max(0, log.length - lines));
  }

  async appendLogs(id: string, version: Version, lines: readonly string[]) {
    this.record(id).logs[version].push(...lines);
  }

  async lockForEdit(id: string, owner: string): Promise<ReleaseLock> {
    const record = this.record(id);
    const holder = this.locks.get(id);
    if (holder !== undefined && holder !== owner) {
      throw new AppStoreError("locked", `${record.info.name} is being edited in another Conversation`);
    }
    this.locks.set(id, owner);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.locks.get(id) === owner) this.locks.delete(id);
    };
  }

  /** Plays the Bridge: writes one `localStorage` key of Stable's real data or the Draft data. */
  async writeData(id: string, version: Version, key: string, value: string) {
    this.dataOf(id, version).set(key, value);
  }

  async updateData({ app, version, key, expected, value }: MiniAppDataUpdate) {
    const data = this.dataOf(app, version);
    const current = data.get(key) ?? null;
    if (current === value) return;
    if (current !== expected) throw new Error("The stored value changed. Read it again before updating.");
    if (value === null) data.delete(key);
    else data.set(key, value);
  }

  private startDraft(record: AppRecord) {
    if (record.draft) return;
    record.draft = new Map(record.stable ?? []);
    record.draftData = new Map(record.data);
  }

  private summary(id: string): AppSummary {
    const record = this.record(id);
    return { ...clone(record.info), hasStable: record.stable !== null, hasDraft: record.draft !== null };
  }

  private record(id: string): AppRecord {
    const record = this.storage.get(id);
    if (!record) throw new AppStoreError("not_found", `No Mini App with id ${id}`);
    return record;
  }

  private withDraft(id: string): AppRecord {
    const record = this.record(id);
    if (!record.draft) throw new AppStoreError("no_draft", `${record.info.name} has no Draft`);
    return record;
  }

  private files(id: string, version: Version): Map<string, string> {
    const record = this.record(id);
    const files = version === "draft" ? record.draft : record.stable;
    if (!files) throw new AppStoreError(version === "draft" ? "no_draft" : "no_stable", `${record.info.name} has no ${version === "draft" ? "Draft" : "Stable"}`);
    return files;
  }

  private dataOf(id: string, version: Version): Map<string, string> {
    const record = version === "draft" ? this.withDraft(id) : this.record(id);
    return version === "draft" ? record.draftData! : record.data;
  }

  private freeId(name: string): string {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX_APP_ID_LENGTH - 4).replace(/-+$/, "") || "app";
    let id = base;
    for (let n = 2; this.storage.has(id); n++) id = `${base}-${n}`;
    if (!APP_ID.test(id)) throw new AppStoreError("invalid_info", `can't make an id from ${JSON.stringify(name)}`);
    return id;
  }
}

/** The AppStore contract's world over a FakeAppStore. */
export function fakeAppStoreWorld(): AppStoreWorld {
  const backing = FakeAppStore.backing();
  const bridge = new FakeAppStore(backing);
  return { open: () => new FakeAppStore(backing), writeData: (id, version, key, value) => bridge.writeData(id, version, key, value) };
}

function checkInfo(info: NewApp) {
  const problems: string[] = [];
  if (typeof info.name !== "string" || info.name.trim() === "") problems.push("name must not be empty");
  if (typeof info.description !== "string" || /[\r\n]/.test(info.description)) problems.push("description must be one line");
  if (!info.icon || typeof info.icon.emoji !== "string" || info.icon.emoji === "") problems.push("icon.emoji must not be empty");
  if (!info.icon || !ICON_COLOR.test(info.icon.color)) problems.push("icon.color must be #rrggbb");
  if (!Array.isArray(info.capabilities) || info.capabilities.some((c) => !CAPABILITIES.includes(c))) {
    problems.push(`capabilities must be among ${CAPABILITIES.join(", ")}`);
  }
  if (problems.length > 0) throw new AppStoreError("invalid_info", problems.join("; "));
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
