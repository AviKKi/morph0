// Mini Apps on disk (#7). One folder per Mini App under `apps/`, in the Host's private storage:
//
//   apps/<id>/app.json          the descriptor (AppInfo); its presence is what makes the folder a Mini App
//   apps/<id>/stable/…          Stable's source files, by relative path
//   apps/<id>/draft/…           the Draft's source files; the folder exists exactly while there is a Draft
//   apps/<id>/data/…            Stable's (the real) localStorage: one file per key, named by dataKeyFile
//   apps/<id>/draft-data/…      the Draft data, the same way
//   apps/<id>/logs/<version>.log console lines, one per line
//   apps/<id>/logs/<version>.crash.json  the version's last crash record (written by the runtime)
//   apps/<id>/build/<version>/  built bundles: a cache the runtime owns and may delete at any time
//
// Source files are the truth; nothing here reads a bundle.
import {
  APP_ID, AppStoreError, CAPABILITIES, ENTRY_FILE, ICON_COLOR, MAX_APP_ID_LENGTH, MAX_FILES, MAX_SOURCE_BYTES, SOURCE_PATH, STARTER_APP_TSX,
} from "@morph0/contracts";
import type { AppInfo, AppInfoPatch, AppStore, AppSummary, HostFiles, NewApp, ReleaseLock, Version } from "@morph0/contracts";

const APPS = "apps";

/** Where each part of a Mini App lives, as HostFiles paths. */
export type AppPaths = {
  root: string;
  info: string;
  code(version: Version): string;
  data(version: Version): string;
  logs(version: Version): string;
  /** The version's last crash record (the runtime's, #29). */
  crash(version: Version): string;
  bundle(version: Version): string;
};

export function appPaths(id: string): AppPaths {
  const root = `${APPS}/${id}`;
  return {
    root,
    info: `${root}/app.json`,
    code: (version) => `${root}/${version}`,
    data: (version) => `${root}/${version === "draft" ? "draft-data" : "data"}`,
    logs: (version) => `${root}/logs/${version}.log`,
    crash: (version) => `${root}/logs/${version}.crash.json`,
    bundle: (version) => `${root}/build/${version}`,
  };
}

/**
 * The file name of a localStorage key in a data folder: `k` and the key's UTF-8 bytes in base64url,
 * unpadded. Any key gets a valid, distinct name; the Bridge writes data under the same names.
 */
export function dataKeyFile(key: string): string {
  return `k${base64url(new TextEncoder().encode(key))}`;
}

function keyOfFile(name: string): string | null {
  if (!/^k[A-Za-z0-9_-]*$/.test(name)) return null;
  const bytes = unbase64url(name.slice(1));
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

export function createAppStore(files: HostFiles): AppStore {
  /** Edit locks belong to this store object, as they belong to one process. */
  const locks = new Map<string, string>();

  async function info(id: string): Promise<AppInfo> {
    const text = APP_ID.test(id) ? await files.read(appPaths(id).info) : null;
    if (text === null) throw new AppStoreError("not_found", `No Mini App with id ${id}`);
    return JSON.parse(text) as AppInfo;
  }

  async function summary(id: string): Promise<AppSummary> {
    const app = await info(id);
    const paths = appPaths(id);
    const [hasStable, hasDraft] = await Promise.all([files.exists(paths.code("stable")), files.exists(paths.code("draft"))]);
    return { ...app, hasStable, hasDraft };
  }

  /** The app, which must have a Draft. */
  async function withDraft(id: string): Promise<AppSummary> {
    const app = await summary(id);
    if (!app.hasDraft) throw new AppStoreError("no_draft", `${app.name} has no Draft`);
    return app;
  }

  /** The folder of a version's code, which must exist. */
  async function codeOf(id: string, version: Version): Promise<string> {
    const app = await summary(id);
    if (version === "draft" ? !app.hasDraft : !app.hasStable) {
      throw new AppStoreError(version === "draft" ? "no_draft" : "no_stable", `${app.name} has no ${version === "draft" ? "Draft" : "Stable"}`);
    }
    return appPaths(id).code(version);
  }

  /** The files the next Draft edit starts from: the Draft's, else Stable's, else none. */
  async function editBase(app: AppSummary): Promise<string | null> {
    if (app.hasDraft) return appPaths(app.id).code("draft");
    if (app.hasStable) return appPaths(app.id).code("stable");
    return null;
  }

  /** Starts the Draft if there is none: Stable's files, and Draft data as a copy of the real data. */
  async function startDraft(app: AppSummary) {
    if (app.hasDraft) return;
    const paths = appPaths(app.id);
    await copyOrClear(paths.data("stable"), paths.data("draft"));
    // The code folder last: its existence is the Draft's.
    await files.copy(paths.code("stable"), paths.code("draft"));
  }

  /**
   * What a Draft leaves besides its code and data once it is kept or discarded: its bundle, logs and
   * crash record. The next Draft starts clean, so read_logs("draft") never shows an older Draft's lines.
   */
  async function endDraft(id: string) {
    const paths = appPaths(id);
    await files.remove(paths.bundle("draft"));
    await files.remove(paths.logs("draft"));
    await files.remove(paths.crash("draft"));
  }

  async function copyOrClear(from: string, to: string) {
    if (await files.exists(from)) await files.copy(from, to);
    else await files.remove(to);
  }

  async function freeId(name: string): Promise<string> {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX_APP_ID_LENGTH - 4).replace(/-+$/, "") || "app";
    let id = base;
    for (let n = 2; await files.exists(appPaths(id).root); n++) id = `${base}-${n}`;
    if (!APP_ID.test(id)) throw new AppStoreError("invalid_info", `can't make an id from ${JSON.stringify(name)}`);
    return id;
  }

  return {
    async list() {
      const ids = (await files.list(APPS)).filter((name) => name.endsWith("/")).map((name) => name.slice(0, -1));
      const apps: AppSummary[] = [];
      for (const id of ids.sort()) {
        try {
          apps.push(await summary(id));
        } catch (e) {
          if (!(e instanceof AppStoreError && e.code === "not_found")) throw e;
        }
      }
      return apps;
    },

    get: summary,

    async create(app: NewApp) {
      checkInfo(app);
      const id = await freeId(app.name);
      const paths = appPaths(id);
      await files.write(`${paths.code("draft")}/${ENTRY_FILE}`, STARTER_APP_TSX);
      // app.json last: until it exists, the folder is not a Mini App.
      await files.write(paths.info, JSON.stringify(pick({ id, ...app }), null, 2));
      return summary(id);
    },

    async updateInfo(id, patch: AppInfoPatch) {
      const current = await info(id);
      const { id: _ignored, ...rest } = patch as AppInfoPatch & { id?: string };
      const next = pick({ ...current, ...rest, id });
      checkInfo(next);
      await files.write(appPaths(id).info, JSON.stringify(next, null, 2));
      return next;
    },

    async listFiles(id, version) {
      return walk(files, await codeOf(id, version));
    },

    async readFile(id, version, path) {
      const dir = await codeOf(id, version);
      const content = SOURCE_PATH.test(path) ? await files.read(`${dir}/${path}`) : null;
      if (content === null) throw new AppStoreError("file_not_found", `${path} does not exist in the ${version} of ${id}`);
      return content;
    },

    async writeFile(id, path, content) {
      const app = await summary(id);
      if (!SOURCE_PATH.test(path)) throw new AppStoreError("invalid_path", `${JSON.stringify(path)} is not a source path: use relative .ts/.tsx paths like components/Chart.tsx`);
      const base = await editBase(app);
      const others = base === null ? [] : (await walk(files, base)).filter((p) => p !== path);
      if (others.length + 1 > MAX_FILES) throw new AppStoreError("too_many_files", `A Mini App has at most ${MAX_FILES} files`);
      let bytes = utf8Length(content);
      for (const other of others) bytes += utf8Length((await files.read(`${base}/${other}`)) ?? "");
      if (bytes > MAX_SOURCE_BYTES) throw new AppStoreError("too_large", `A Mini App has at most ${MAX_SOURCE_BYTES} bytes of source`);
      await startDraft(app);
      await files.write(`${appPaths(id).code("draft")}/${path}`, content);
    },

    async deleteFile(id, path) {
      const app = await summary(id);
      if (path === ENTRY_FILE) throw new AppStoreError("entry_required", `${ENTRY_FILE} is the entry and can't be deleted`);
      const base = await editBase(app);
      if (base === null || !SOURCE_PATH.test(path) || (await files.read(`${base}/${path}`)) === null) {
        throw new AppStoreError("file_not_found", `${path} does not exist in the draft of ${id}`);
      }
      await startDraft(app);
      await files.remove(`${appPaths(id).code("draft")}/${path}`);
    },

    async keep(id) {
      await withDraft(id);
      const paths = appPaths(id);
      await files.move(paths.code("draft"), paths.code("stable"));
      await files.remove(paths.data("draft"));
      await endDraft(id);
    },

    async discard(id) {
      const app = await withDraft(id);
      const paths = appPaths(id);
      if (!app.hasStable) {
        await files.remove(paths.root);
        locks.delete(id);
        return;
      }
      await files.remove(paths.code("draft"));
      await files.remove(paths.data("draft"));
      await endDraft(id);
    },

    async resetDraftData(id) {
      await withDraft(id);
      const paths = appPaths(id);
      await copyOrClear(paths.data("stable"), paths.data("draft"));
    },

    async deleteApp(id) {
      await info(id);
      await files.remove(appPaths(id).root);
      locks.delete(id);
    },

    async readData(id, version, key) {
      if (version === "draft") await withDraft(id);
      else await info(id);
      const dir = appPaths(id).data(version);
      if (key !== undefined) {
        const value = await files.read(`${dir}/${dataKeyFile(key)}`);
        return value === null ? {} : { [key]: value };
      }
      const data: Record<string, string> = Object.create(null);
      for (const name of await files.list(dir)) {
        const decoded = keyOfFile(name);
        if (decoded === null) continue;
        const value = await files.read(`${dir}/${name}`);
        if (value !== null) data[decoded] = value;
      }
      return data;
    },

    async readLogs(id, version, lines = 200) {
      await info(id);
      const text = (await files.read(appPaths(id).logs(version))) ?? "";
      const all = text === "" ? [] : text.replace(/\n$/, "").split("\n");
      return all.slice(Math.max(0, all.length - lines));
    },

    async appendLogs(id, version, lines) {
      await info(id);
      if (lines.length === 0) return;
      await files.append(appPaths(id).logs(version), lines.map((l) => l.replace(/\n/g, " ")).join("\n") + "\n");
    },

    async lockForEdit(id, owner): Promise<ReleaseLock> {
      const app = await info(id);
      const holder = locks.get(id);
      if (holder !== undefined && holder !== owner) throw new AppStoreError("locked", `${app.name} is being edited in another Conversation`);
      locks.set(id, owner);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (locks.get(id) === owner) locks.delete(id);
      };
    },
  };
}

/** Every file under `dir`, as sorted paths relative to it. */
async function walk(files: HostFiles, dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const name of await files.list(dir)) {
    if (name.endsWith("/")) out.push(...(await walk(files, `${dir}/${name.slice(0, -1)}`, `${prefix}${name}`)));
    else out.push(`${prefix}${name}`);
  }
  return out.sort();
}

/** Exactly app.json's fields, in a stable order. */
function pick(app: AppInfo): AppInfo {
  return { id: app.id, name: app.name, description: app.description, icon: app.icon && { emoji: app.icon.emoji, color: app.icon.color }, capabilities: app.capabilities };
}

function checkInfo(info: NewApp) {
  const problems: string[] = [];
  if (typeof info.name !== "string" || info.name.trim() === "") problems.push("name must not be empty");
  if (typeof info.description !== "string" || /[\r\n]/.test(info.description)) problems.push("description must be one line");
  if (!info.icon || typeof info.icon.emoji !== "string" || info.icon.emoji === "") problems.push("icon.emoji must not be empty");
  if (!info.icon || typeof info.icon.color !== "string" || !ICON_COLOR.test(info.icon.color)) problems.push("icon.color must be #rrggbb");
  if (!Array.isArray(info.capabilities) || info.capabilities.some((c) => !CAPABILITIES.includes(c))) {
    problems.push(`capabilities must be among ${CAPABILITIES.join(", ")}`);
  }
  if (problems.length > 0) throw new AppStoreError("invalid_info", problems.join("; "));
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function base64url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = i + 2 < bytes.length ? 4 : i + 1 < bytes.length ? 3 : 2;
    for (let c = 0; c < chars; c++) out += ALPHABET[(n >> (18 - 6 * c)) & 63];
  }
  return out;
}

function unbase64url(text: string): Uint8Array | null {
  if (text.length % 4 === 1) return null;
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const chunk = text.slice(i, i + 4);
    let n = 0;
    for (let c = 0; c < 4; c++) n = (n << 6) | (c < chunk.length ? ALPHABET.indexOf(chunk[c]) : 0);
    bytes.push((n >> 16) & 255);
    if (chunk.length > 2) bytes.push((n >> 8) & 255);
    if (chunk.length > 3) bytes.push(n & 255);
  }
  return new Uint8Array(bytes);
}
