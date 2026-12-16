import { MAX_AGENT_LIST, MAX_AGENT_READ_BASE64_BYTES, MAX_AGENT_READ_BYTES } from "../app-data";
import type { AppData, AppDataEntry, AppDataRead, AppSqlParam, AppSqlResult } from "../app-data";
import type { Version } from "../apps";

/**
 * In-memory AppData: each Mini App version's files by path (directories implied by the files under them).
 * Paths follow the real rules in a simplified form (no leading `/`, no `.`/`..`
 * or empty segment). `running` plays a version in use (`"<app>/<version>"`): write, delete and sql refuse
 * it. SQL isn't run: each `sql` call answers the next of `sqlScript` (an empty result when it runs out) and
 * is recorded in `sqlRequests`.
 */
export class FakeAppData implements AppData {
  readonly files = new Map<string, Map<string, Uint8Array>>();
  readonly running = new Set<string>();
  readonly sqlScript: Partial<AppSqlResult>[] = [];
  readonly sqlRequests: { app: string; version: Version; db: string; sql: string; params?: AppSqlParam[] }[] = [];

  /** One version's files, made on first use. */
  area(app: string, version: Version): Map<string, Uint8Array> {
    const key = `${app}/${version}`;
    let area = this.files.get(key);
    if (!area) this.files.set(key, (area = new Map()));
    return area;
  }

  async list(app: string, version: Version, path = "") {
    const base = path === "" ? "" : `${check(path)}/`;
    const entries = new Map<string, AppDataEntry>();
    for (const [file, bytes] of this.area(app, version)) {
      if (!file.startsWith(base)) continue;
      const segments = file.split("/");
      for (let i = 1; i < segments.length; i++) {
        const dir = segments.slice(0, i).join("/");
        if (dir.startsWith(base)) entries.set(dir, { path: dir, type: "directory", size: 0, modified: 0 });
      }
      entries.set(file, { path: file, type: "file", size: bytes.length, modified: 0 });
    }
    const sorted = [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { entries: sorted.slice(0, MAX_AGENT_LIST), truncated: sorted.length > MAX_AGENT_LIST };
  }

  async read(app: string, version: Version, path: string, options: { encoding: "utf8" | "base64"; offset?: number }): Promise<AppDataRead> {
    const bytes = this.area(app, version).get(check(path));
    if (!bytes) throw new Error(`No file "${path}" in the ${version === "draft" ? "Draft data" : "persistent data"}.`);
    const offset = Math.min(options.offset ?? 0, bytes.length);
    const max = options.encoding === "utf8" ? MAX_AGENT_READ_BYTES : MAX_AGENT_READ_BASE64_BYTES;
    const part = bytes.subarray(offset, offset + max);
    const data = options.encoding === "utf8" ? new TextDecoder().decode(part) : btoa(String.fromCharCode(...part));
    return { data, encoding: options.encoding, size: bytes.length, offset, bytesRead: part.length };
  }

  async write(app: string, version: Version, path: string, content: string, options: { encoding: "utf8" | "base64"; append?: boolean }) {
    this.refuseRunning(app, version);
    const area = this.area(app, version);
    const bytes = options.encoding === "utf8" ? new TextEncoder().encode(content) : Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
    const old = options.append ? area.get(check(path)) ?? new Uint8Array() : new Uint8Array();
    const next = new Uint8Array(old.length + bytes.length);
    next.set(old);
    next.set(bytes, old.length);
    area.set(check(path), next);
  }

  async delete(app: string, version: Version, path: string, recursive = false) {
    this.refuseRunning(app, version);
    const area = this.area(app, version);
    const p = check(path);
    if (area.delete(p)) return true;
    const under = [...area.keys()].filter((k) => k.startsWith(`${p}/`));
    if (under.length === 0) return false;
    if (!recursive) throw new Error(`"${path}" is a directory that isn't empty: pass recursive to delete it.`);
    for (const k of under) area.delete(k);
    return true;
  }

  async sql(app: string, version: Version, db: string, sql: string, params?: AppSqlParam[]): Promise<AppSqlResult> {
    this.refuseRunning(app, version);
    this.sqlRequests.push({ app, version, db, sql, ...(params ? { params } : {}) });
    return { columns: [], rows: [], truncated: false, changes: 0, lastInsertRowid: 0, ...this.sqlScript.shift() };
  }

  private refuseRunning(app: string, version: Version) {
    if (this.running.has(`${app}/${version}`)) throw new Error("This version is running. Close it or wait for its preview run to end, then try again.");
  }
}

function check(path: string): string {
  const p = path.endsWith("/") ? path.slice(0, -1) : path;
  if (p === "" || p.startsWith("/") || p.split("/").some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`Invalid path "${path}": paths are relative to this Mini App's files.`);
  }
  return p;
}
