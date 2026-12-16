// The Bridge: everything Mini App code can reach beyond NSH itself (#8, spec "Bridge").
//
// Renderer-agnostic: NSH implements it over `host.call` (the `morph0.*` messages in
// schemas/host-calls.json); a future HTML/JS Renderer implements the same messages over `postMessage`.
// The Agent reads this file in its instructions.
//
// Capabilities a Mini App declares in app.json: "storage" (always granted: localStorage, files and sqlite),
// "network", "sms.read", "sensors", "location". The user grants each at its first use (Allow / Not now /
// Deny) and can revoke it in settings at any time. Every Capability failure is a CapabilityError, also
// written to the console; files and sqlite throw StorageError.

/** `localStorage`, as on the web: synchronous strings, scoped to this Mini App (a Draft gets its Draft data). */
interface Storage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  /** Throws `QuotaExceededError` past 5 MB of keys and values for this Mini App. */
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}
declare var localStorage: Storage;

/** What `localStorage.setItem` throws past the 5 MB quota. `name` is "QuotaExceededError", as on the web. */
declare class QuotaExceededError extends Error {
  readonly name: "QuotaExceededError";
}

// `fetch` is the web standard (the Bridge's, over morph0.network.fetch; the whole response is read
// before it resolves, so there is no streaming). With "network" granted, any `https://` URL works; plain
// `http://` is blocked (a TypeError). Requests never carry the Host's credentials: no shared cookies, no
// added headers. Without "network" declared, or once the user says no, fetch throws a CapabilityError.

declare module "morph0" {
  export type CapabilityName = "storage" | "network" | "sms.read" | "sensors" | "location";

  /**
   * - `undeclared`: the Capability isn't in app.json. Thrown at once with no prompt: declare it.
   * - `denied`: the user chose Deny, or Not now for this run.
   * - `revoked`: turned off in settings while running. In-flight calls and watches end with it; the
   *   Mini App keeps running.
   * - `os_denied`: Android refused (including Android 15+ restricted settings for SMS).
   */
  export type CapabilityErrorCode = "undeclared" | "denied" | "revoked" | "os_denied";

  export class CapabilityError extends Error {
    readonly name: "CapabilityError";
    readonly code: CapabilityErrorCode;
    readonly capability: CapabilityName;
  }

  /** `sms.query` filters. Dates are ms since epoch or `Date`s. */
  export interface SmsQuery {
    /** Sender address or name, exact match. */
    from?: string;
    since?: number | Date;
    until?: number | Date;
    /** Case-insensitive substring of the body. */
    contains?: string;
    /** Default 100. */
    limit?: number;
  }

  export interface SmsMessage {
    id: string;
    from: string;
    /** ms since epoch */
    date: number;
    body: string;
  }

  /** Needs "sms.read". Inbox only, newest first. No sending, no listening for new messages. */
  export const sms: {
    query(query?: SmsQuery): Promise<SmsMessage[]>;
  };

  export type MotionSensor = "accelerometer" | "gyroscope";
  export type Sensor = MotionSensor | "light";

  /** Accelerometer in m/s², gyroscope in rad/s. `timestamp` is ms since epoch. */
  export interface MotionReading {
    x: number;
    y: number;
    z: number;
    timestamp: number;
  }
  export interface LightReading {
    lux: number;
    timestamp: number;
  }

  /**
   * Needs "sensors". Watches run only while the Mini App is on screen: they pause when it's hidden and
   * resume when it's back. Each `watch` returns its unsubscribe.
   */
  export const sensors: {
    watch(sensor: MotionSensor, options: { hz?: number }, callback: (reading: MotionReading) => void): () => void;
    watch(sensor: "light", options: { hz?: number }, callback: (reading: LightReading) => void): () => void;
    /** Steps counted since the device booted. Android asks for Physical activity after the user's Allow. */
    steps(): Promise<number>;
  };

  export interface LocationFix {
    latitude: number;
    longitude: number;
    /** Metres. */
    accuracy: number;
    altitude: number | null;
    /** ms since epoch */
    timestamp: number;
    /** False when the user granted only approximate location. */
    precise: boolean;
  }

  /** Needs "location". Foreground only; `watch` pauses while the Mini App is hidden. */
  export const location: {
    /** Asks for a precise fix by default; resolves an approximate one when that's all that's granted. */
    current(options?: { precise?: boolean }): Promise<LocationFix>;
    watch(callback: (fix: LocationFix) => void): () => void;
  };

  /**
   * What `files` and `sqlite` throw (always with a readable `message`):
   * - `not_found`: no file, directory or database there.
   * - `exists`: something is in the way (`mkdir` onto a file, a `move` onto a directory).
   * - `not_a_file` / `not_a_directory`: the path names the other kind.
   * - `not_empty`: `delete` of a non-empty directory without `{ recursive: true }`.
   * - `invalid_path`: not a relative path inside this Mini App's files (absolute, `..`, `.`, empty or hidden
   *   segment, control character or backslash, over 1024 bytes, 255 per name or 32 levels), a link, or a name
   *   ending in -journal/-wal/-shm.
   * - `quota`: this Mini App's files and databases would pass 100 MiB, or 10,000 entries, or 16 open databases.
   * - `too_large`: over 8 MiB in one read or write (read big files in parts, write them with `append`), or a
   *   query result over 10,000 rows or 8 MiB (add LIMIT/OFFSET), or one row over ~2 MB.
   * - `unsupported`: SQL that Mini Apps can't run: ATTACH/DETACH, BEGIN/COMMIT/ROLLBACK/SAVEPOINT (use `batch`),
   *   VACUUM INTO, a PRAGMA outside the allowed few, or several statements in `run`/`query`/`get`.
   * - `sqlite`: SQLite refused the statement (syntax, constraint, missing table…); `message` is SQLite's.
   * - `closed`: the Database was closed (open it again), or the Mini App is closing.
   * - `io`: the device couldn't read or write (storage full, a failed call).
   */
  export type StorageErrorCode =
    | "not_found" | "exists" | "not_a_file" | "not_a_directory" | "not_empty" | "invalid_path"
    | "quota" | "too_large" | "unsupported" | "sqlite" | "closed" | "io";

  export class StorageError extends Error {
    readonly name: "StorageError";
    readonly code: StorageErrorCode;
    /** The path or database the call named, as given. */
    readonly path?: string;
  }

  export interface FileInfo {
    /** The last segment: "photo.jpg". */
    name: string;
    /** From the root of this Mini App's files: "photos/photo.jpg". */
    path: string;
    type: "file" | "directory";
    /** Bytes; 0 for a directory. */
    size: number;
    /** Last modified, ms since epoch. */
    modified: number;
  }

  /**
   * Needs "storage" (always granted, no prompt). This Mini App's own private files, kept with its data: a Draft
   * runs on a copy, Keep keeps the real files. Paths are relative, `/`-separated ("notes/today.txt"); "" is the
   * root. Text is UTF-8. Every call is a Promise and calls run in order. 100 MiB in all (files and databases);
   * at most 8 MiB per read or write call. Use files for documents, images, exports and anything binary; use
   * `localStorage` for small settings; use `sqlite` for records you query.
   */
  export const files: {
    readText(path: string): Promise<string>;
    /** The whole file, or `length` bytes from `offset` (for files over 8 MiB). */
    readBytes(path: string, options?: { offset?: number; length?: number }): Promise<Uint8Array>;
    /** Creates or replaces the file (atomically), or adds to its end with `{ append: true }`. Creates parent directories. */
    writeText(path: string, text: string, options?: { append?: boolean }): Promise<void>;
    writeBytes(path: string, bytes: Uint8Array | ArrayBuffer, options?: { append?: boolean }): Promise<void>;
    /** The directory's entries ("" for the root), sorted by path; every level below with `{ recursive: true }`. */
    list(path?: string, options?: { recursive?: boolean }): Promise<FileInfo[]>;
    /** null when nothing is there. */
    stat(path: string): Promise<FileInfo | null>;
    exists(path: string): Promise<boolean>;
    /** Creates the directory and any missing parents; nothing happens if it exists. */
    mkdir(path: string): Promise<void>;
    /** Renames a file or directory, replacing a file at `to`. */
    move(from: string, to: string): Promise<void>;
    /** Deletes a file or an empty directory (any directory with `{ recursive: true }`). Resolves false if nothing was there. */
    delete(path: string, options?: { recursive?: boolean }): Promise<boolean>;
  };

  /** What SQLite gives back: INTEGER as number (bigint beyond ±2^53−1), REAL as number, TEXT, BLOB as Uint8Array, NULL. */
  export type SqlValue = null | number | bigint | string | Uint8Array;
  /** What a `?` takes: booleans store 1/0; whole numbers are INTEGER, others REAL; no NaN/Infinity, Dates or objects. */
  export type SqlParam = SqlValue | boolean | ArrayBuffer;
  /** A row as an object by column name (alias duplicate names: the last one wins). */
  export type Row = Record<string, SqlValue>;

  export interface RunResult {
    /** Rows the statement inserted, updated or deleted (triggers' included). */
    changes: number;
    /** The rowid of the last INSERT on this database. */
    lastInsertRowid: number | bigint;
  }

  export interface BatchStatement {
    sql: string;
    params?: SqlParam[];
  }

  export interface BatchResult extends RunResult {
    /** The rows a SELECT (or RETURNING) gave; [] otherwise. */
    rows: Row[];
  }

  export interface Database {
    /** Its file in this Mini App's files: "budget.db". */
    readonly name: string;
    /** Runs a script of `;`-separated statements without parameters (CREATE TABLE …; CREATE INDEX …), all in one transaction. */
    exec(sql: string): Promise<void>;
    /** One statement with `?` parameters: INSERT, UPDATE, DELETE, CREATE… */
    run(sql: string, params?: SqlParam[]): Promise<RunResult>;
    /** One statement's rows (at most 10,000 / 8 MiB: page with LIMIT/OFFSET). */
    query<T extends Row = Row>(sql: string, params?: SqlParam[]): Promise<T[]>;
    /** The first row, or undefined. */
    get<T extends Row = Row>(sql: string, params?: SqlParam[]): Promise<T | undefined>;
    /** Several statements, atomically: all of them or, when one fails, none (the error is thrown). */
    batch(statements: (string | BatchStatement)[]): Promise<BatchResult[]>;
    /** Closes it; its other calls then throw `closed`. Optional: a Mini App's databases close with it. */
    close(): Promise<void>;
  }

  /**
   * Needs "storage". SQLite databases among this Mini App's files (Android's SQLite; foreign keys on). Keep the
   * schema version in `PRAGMA user_version` and migrate forward when the app starts:
   *
   *   const db = await sqlite.open("budget");
   *   await db.exec("CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, label TEXT NOT NULL, cents INTEGER NOT NULL, at INTEGER NOT NULL)");
   *   await db.run("INSERT INTO entries (label, cents, at) VALUES (?, ?, ?)", ["Coffee", 450, Date.now()]);
   *   const rows = await db.query<{ label: string; cents: number }>("SELECT label, cents FROM entries ORDER BY at DESC LIMIT ?", [50]);
   *
   * Allowed PRAGMAs: user_version, application_id, foreign_keys, defer_foreign_keys, recursive_triggers (read or
   * set); table_info, table_xinfo, table_list, index_list, index_info, index_xinfo, foreign_key_list,
   * foreign_key_check, integrity_check, quick_check, page_count, page_size, freelist_count, optimize (read).
   */
  export const sqlite: {
    /** Opens the database file `name` (".db" added unless there), creating it if missing. */
    open(name: string): Promise<Database>;
  };
}
