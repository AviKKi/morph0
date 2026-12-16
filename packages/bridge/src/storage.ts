// `files` and `sqlite` from the `morph0` module in a Mini App view (#60), over morph0.files.* and
// morph0.sqlite.* (packages/contracts/schemas/host-calls.json).
//
// - `files`: the Mini App's own files, in its data folder's `files/` (Draft data for a Draft). Paths are
//   relative; Kotlin checks them (no `..`, absolute paths or links) and the 100 MiB quota. Bytes cross as
//   base64, at most [maxCallBytes] per call.
// - `sqlite`: databases among those files. Values JSON can't carry cross as tagged objects: `{$blob}`,
//   `{$bigint}`, and `{$real}` (non-finite numbers, replies only).
//
// Each call is one `host.call` with no timeout: calls run in order on Kotlin's storage thread, and a timeout
// would leave work running out of order. A failure is a `StorageError` (`code`, `message`, `path`), never
// written to the console: Mini Apps routinely handle `not_found`.
//
// Like the Bridge's other parts, `startStorage` runs inside the Mini App's VM as its own source text
// (`bridgePrelude`): only its parameters and the VM's globals. It needs `startCapabilities` first.

import type { BridgeCall } from "./capabilities";

/** Puts `files`, `sqlite` and `StorageError` on `scope`'s `morph0` module. */
export function startStorage(scope: object, call: BridgeCall, maxCallBytes: number): void {
  const bridge = (scope as { __morph0_bridge: { module: Record<string, unknown> } }).__morph0_bridge;

  class StorageError extends Error {
    readonly code: string;
    readonly path: string | undefined;
    constructor(code: string, message: string, path?: string) {
      super(message);
      this.name = "StorageError";
      this.code = code;
      this.path = path;
    }
  }

  const toBase64 = (bytes: Uint8Array): string => {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  };
  const fromBase64 = (text: string): Uint8Array => {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };

  type Reply = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; path?: string } };
  const request = async (name: string, data: unknown, path?: string): Promise<any> => {
    let reply: Reply;
    try {
      reply = (await call(name, data)) as Reply;
    } catch {
      throw new StorageError("io", `${name} failed`, path);
    }
    if (reply.ok) return reply.value;
    throw new StorageError(reply.error.code, reply.error.message, reply.error.path);
  };

  const text = (what: string, value: unknown): string => {
    if (typeof value !== "string") throw new TypeError(`${what} must be a string`);
    return value;
  };
  const count = (what: string, value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new RangeError(`${what} must be a whole number of bytes, 0 or more`);
    return value;
  };
  const bytesOf = (what: string, value: unknown): Uint8Array => {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError(`${what} must be a Uint8Array or an ArrayBuffer`);
  };
  const tooLarge = (path: string) =>
    new StorageError("too_large", `More than ${maxCallBytes / 1024 / 1024} MiB in one call: write big files in parts with { append: true }, and read them with { offset, length }.`, path);

  const files = {
    async readText(path: string): Promise<string> {
      return request("morph0.files.read", { path: text("files.readText: path", path), encoding: "utf8" }, path);
    },
    async readBytes(path: string, options?: { offset?: number; length?: number }): Promise<Uint8Array> {
      const data: Record<string, unknown> = { path: text("files.readBytes: path", path), encoding: "base64" };
      const offset = count("files.readBytes: offset", options?.offset);
      const length = count("files.readBytes: length", options?.length);
      if (length !== undefined && length > maxCallBytes) throw tooLarge(path);
      if (offset !== undefined) data.offset = offset;
      if (length !== undefined) data.length = length;
      return fromBase64(await request("morph0.files.read", data, path));
    },
    async writeText(path: string, value: string, options?: { append?: boolean }): Promise<void> {
      const data = { path: text("files.writeText: path", path), data: text("files.writeText: text", value), encoding: "utf8", append: !!options?.append };
      await request("morph0.files.write", data, path);
    },
    async writeBytes(path: string, value: Uint8Array | ArrayBuffer, options?: { append?: boolean }): Promise<void> {
      text("files.writeBytes: path", path);
      const bytes = bytesOf("files.writeBytes: bytes", value);
      if (bytes.length > maxCallBytes) throw tooLarge(path);
      await request("morph0.files.write", { path, data: toBase64(bytes), encoding: "base64", append: !!options?.append }, path);
    },
    async list(path: string = "", options?: { recursive?: boolean }): Promise<unknown[]> {
      return request("morph0.files.list", { path: text("files.list: path", path), recursive: !!options?.recursive }, path);
    },
    async stat(path: string): Promise<unknown> {
      return request("morph0.files.stat", { path: text("files.stat: path", path) }, path);
    },
    async exists(path: string): Promise<boolean> {
      return (await files.stat(path)) !== null;
    },
    async mkdir(path: string): Promise<void> {
      await request("morph0.files.mkdir", { path: text("files.mkdir: path", path) }, path);
    },
    async move(from: string, to: string): Promise<void> {
      await request("morph0.files.move", { from: text("files.move: from", from), to: text("files.move: to", to) }, from);
    },
    async delete(path: string, options?: { recursive?: boolean }): Promise<boolean> {
      return request("morph0.files.delete", { path: text("files.delete: path", path), recursive: !!options?.recursive }, path);
    },
  };

  const INT64_MIN = BigInt("-9223372036854775808");
  const INT64_MAX = BigInt("9223372036854775807");
  const param = (value: unknown): unknown => {
    if (value === null || value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new TypeError(`SQLite can't store ${value}: pass a finite number, or null`);
      return value;
    }
    if (typeof value === "bigint") {
      if (value < INT64_MIN || value > INT64_MAX) throw new RangeError(`${value} doesn't fit SQLite's 64-bit INTEGER`);
      return { $bigint: value.toString() };
    }
    if (typeof value === "string") return value;
    if (value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return { $blob: toBase64(bytesOf("a BLOB", value)) };
    if (value instanceof Date) throw new TypeError("SQLite has no date type: store date.getTime() or date.toISOString()");
    throw new TypeError("SQLite can't store an object: JSON.stringify it first");
  };
  const params = (values: unknown): unknown[] => {
    if (values === undefined) return [];
    if (!Array.isArray(values)) throw new TypeError("params is an array of values for ? placeholders; named parameters aren't supported");
    return values.map(param);
  };
  const cell = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    const tagged = value as { $blob?: string; $bigint?: string; $real?: string };
    if (tagged.$blob !== undefined) return fromBase64(tagged.$blob);
    if (tagged.$bigint !== undefined) return BigInt(tagged.$bigint);
    if (tagged.$real !== undefined) return Number(tagged.$real);
    return value;
  };
  type Result = { columns: string[]; rows: unknown[][]; changes: number; lastInsertRowid: unknown };
  const rowsOf = (result: Result) => result.rows.map((row) => Object.fromEntries(result.columns.map((c, i) => [c, cell(row[i])])));
  const runResult = (result: Result) => ({ changes: result.changes, lastInsertRowid: cell(result.lastInsertRowid) });

  const sqlite = {
    async open(name: string): Promise<unknown> {
      const opened: { name: string } = await request("morph0.sqlite.open", { db: text("sqlite.open: name", name) }, name);
      const db = opened.name;
      let closed = false;
      const live = () => {
        if (closed) throw new StorageError("closed", `This database is closed: open it again with sqlite.open("${db}")`, db);
      };
      const query = (sql: string, values: unknown, rows: "all" | "first" | "none"): Promise<Result> =>
        request("morph0.sqlite.query", { db, sql: text("sql", sql), params: params(values), rows }, db);
      return Object.freeze({
        name: db,
        async exec(sql: string): Promise<void> {
          live();
          await request("morph0.sqlite.exec", { db, sql: text("sql", sql) }, db);
        },
        async run(sql: string, values?: unknown[]) {
          live();
          return runResult(await query(sql, values, "none"));
        },
        async query(sql: string, values?: unknown[]) {
          live();
          return rowsOf(await query(sql, values, "all"));
        },
        async get(sql: string, values?: unknown[]) {
          live();
          return rowsOf(await query(sql, values, "first"))[0];
        },
        async batch(statements: unknown[]) {
          live();
          if (!Array.isArray(statements)) throw new TypeError("batch takes an array of statements: SQL strings or { sql, params }");
          const list = statements.map((s) => {
            if (typeof s === "string") return { sql: s, params: [] };
            if (s !== null && typeof s === "object") {
              const { sql, params: values } = s as { sql: unknown; params?: unknown };
              return { sql: text("sql", sql), params: params(values) };
            }
            throw new TypeError("batch takes an array of statements: SQL strings or { sql, params }");
          });
          if (list.length === 0) return [];
          const results: Result[] = await request("morph0.sqlite.batch", { db, statements: list }, db);
          return results.map((r) => ({ ...runResult(r), rows: rowsOf(r) }));
        },
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          await request("morph0.sqlite.close", { db }, db);
        },
      });
    },
  };

  Object.defineProperty(bridge.module, "files", { value: Object.freeze(files), enumerable: true });
  Object.defineProperty(bridge.module, "sqlite", { value: Object.freeze(sqlite), enumerable: true });
  Object.defineProperty(bridge.module, "StorageError", { value: StorageError, enumerable: true });
}
