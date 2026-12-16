// A Mini App's own files and SQLite databases (#60): the limits the Bridge (`files`, `sqlite` in the `morph0`
// module) and Kotlin share, and the seam the Agent's app_files/app_sql tools use (Kotlin's appData.* calls).
// Kotlin mirrors the numbers in AppStorageLimits (android/app, AppFileArea.kt).
import type { Version } from "./apps";

/** What a files/sqlite call fails with: the Bridge's 12 codes, and `busy` for the Agent's calls (that version is running). */
export type StorageErrorCode =
  | "not_found" | "exists" | "not_a_file" | "not_a_directory" | "not_empty" | "invalid_path"
  | "quota" | "too_large" | "unsupported" | "sqlite" | "closed" | "io" | "busy";
export const STORAGE_ERROR_CODES: readonly StorageErrorCode[] = [
  "not_found", "exists", "not_a_file", "not_a_directory", "not_empty", "invalid_path",
  "quota", "too_large", "unsupported", "sqlite", "closed", "io", "busy",
];

/** Every file and database under one data folder's `files/` together, separate from localStorage's 5 MB. */
export const FILES_QUOTA_BYTES = 100 * 1024 * 1024;
/** File bytes per read or write call: bigger files are written with append and read in parts. */
export const MAX_FILE_CALL_BYTES = 8 * 1024 * 1024;
/** Files and directories per data folder. */
export const MAX_FILE_ENTRIES = 10_000;
/** A query's result: at most this many rows and bytes of values per call (past either: too_large). */
export const MAX_SQL_ROWS = 10_000;
export const MAX_SQL_RESULT_BYTES = 8 * 1024 * 1024;
export const MAX_SQL_LENGTH = 1_000_000;
export const MAX_SQL_PARAMS = 999;
export const MAX_SQL_BATCH = 1000;
export const MAX_OPEN_DATABASES = 16;
/** A whole logical path, in UTF-8 bytes. */
export const MAX_APP_PATH_BYTES = 1024;

/** The Agent's limits: app_files read (text, and raw bytes as base64), list, app_sql rows and text, write. */
export const MAX_AGENT_READ_BYTES = 64 * 1024;
export const MAX_AGENT_READ_BASE64_BYTES = 48 * 1024;
export const MAX_AGENT_LIST = 500;
export const MAX_AGENT_SQL_ROWS = 100;
export const MAX_AGENT_SQL_TEXT = 16 * 1024;
export const MAX_AGENT_WRITE_CHARS = 1_048_576;

export type AppDataEntry = { path: string; type: "file" | "directory"; size: number; modified: number };
export type AppDataList = { entries: AppDataEntry[]; truncated: boolean };
export type AppDataRead = { data: string; encoding: "utf8" | "base64"; size: number; offset: number; bytesRead: number };
/** An SQL value for the Agent: blobs only by size (`hex(col)` in SQL shows them). */
export type AgentSqlCell = null | number | string | { $bigint: string } | { $real: string } | { $bytes: number };
export type AppSqlResult = { columns: string[]; rows: AgentSqlCell[][]; truncated: boolean; changes: number; lastInsertRowid: number | { $bigint: string } };
export type AppSqlParam = string | number | boolean | null;

/**
 * A Mini App's files and databases for the Agent, behind Kotlin's appData.* calls. `draft` is the Draft data
 * (needs a Draft), `stable` the persistent data. Failures throw an Error with the Agent-facing message.
 */
export interface AppData {
  /** Every entry under `path` (default the root), every level, sorted by path; at most MAX_AGENT_LIST. */
  list(app: string, version: Version, path?: string): Promise<AppDataList>;
  read(app: string, version: Version, path: string, options: { encoding: "utf8" | "base64"; offset?: number }): Promise<AppDataRead>;
  write(app: string, version: Version, path: string, content: string, options: { encoding: "utf8" | "base64"; append?: boolean }): Promise<void>;
  /** False when nothing was there. */
  delete(app: string, version: Version, path: string, recursive?: boolean): Promise<boolean>;
  sql(app: string, version: Version, db: string, sql: string, params?: AppSqlParam[]): Promise<AppSqlResult>;
}
