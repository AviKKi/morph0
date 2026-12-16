# Plan 60: Mini App file storage and SQLite

Issue: GitHub #60 (`.cache/plans/issue-60.md`). Map of today's code: `.cache/plans/storage-map-60.md`. Read `AGENTS.md`, `GLOSSARY.md` and `docs/adr/*` first.

The user asked for design decisions to be made at our discretion. Every decision below is final for the implement agent. Where the implementer finds a fact that contradicts this plan (an API that doesn't behave as described), it picks the smallest fix that keeps the stated guarantees and records the deviation in `docs/agents/storage/HANDOFF.md`.

## 0. What the research found (and the spikes)

- **Persistence today.** A Mini App has only `localStorage`: one file per key in `apps/<id>/data/` (Stable) or `apps/<id>/draft-data/` (Draft), written on the shared `io` thread (`MiniAppCalls.kt`, `LocalStorageFiles.kt`). `LocalStorageFiles` reads regular files named `k…` only, so a `files/` subdirectory is invisible to it: it is skipped by `keyFiles()` and by `AppStore.readData` (`keyOfFile("files/")` is null). `clear()` deletes key files only.
- **Draft lifecycle.** All of it is plain recursive copies and deletes on `io`: `AppStore.startDraft` (copy `data` → `draft-data`), Keep (remove `draft-data`), Discard, reset Draft data and delete app (`app-store.ts` L100–233, through `HostFileStore.copy/move/remove`). `ExecutionWorkspace.swap` (Python's first Draft commit) copies `data` → `draft-data` on `io` too. Anything under `data/files/` rides along with no code change. Only the **Draft** view is closed first (`withDraftStopped`, `host/mini-app-view.ts:92`). A **Stable** view can be open and writing while a background turn starts a Draft and copies `data/`, so the copy needs a consistency guarantee (§4.4).
- **Views.** One router per view (`NshMiniAppScreen.create`). `View.destroy()` runs `bridge?.close()` and then posts `nsh.destroy()`. `usesStorage(dir)` is true while any live view (shown or run_draft's hidden one) has that data folder. The Agent's `runtime.writeData` checks `usesStorage` on the UI thread, then enqueues (`AppDataCalls.kt`).
- **Grants.** `MiniAppGrants.CALLS["storage"]` is always granted. `MiniAppGrantsTest` asserts that every `morph0.*` call belongs to a Capability.
- **Linker.** `MORPH0_EXPORTS` in `native/compiler/src/link.rs:69`. The test `morph0_exports_match_what_the_bridge_prelude_provides` (`link_tests.rs:390`) scans `packages/bridge/src/*` for `Object.defineProperty(<x>.module, "<name>"`. The fake builder (`packages/contracts/src/fakes/builder.ts:97`) has no export list, so it needs no change.
- **NSH `host.call`.** Its default timeout is 30 s, and `{ timeout: 0 }` waits forever (`host/.nsh/types/nsh/index.d.ts:2048`). Data crosses as JSON, so `Uint8Array` goes as base64. The JS engine is QuickJS, which has `BigInt`, `TextEncoder`, `btoa` and `atob`. NSH's own `fs.writeFile` caps at 8 MiB, and the Bridge's `fetch` body cap is 8 MiB too (`Network.kt:112`).
- **JVM tests and SQLite.** No module uses Robolectric, and none is in the Gradle cache. The precedent for device tests is `android/runtime/src/androidTest` (platform JUnit 3 `InstrumentationTestCase`, `android.test.InstrumentationTestRunner`, no AndroidX).
- **Spike 1 (sqlite-jdbc on the JVM).** `org.xerial:sqlite-jdbc:3.55.0.0` downloads from Maven Central (network works) and runs on this Mac (arm64, SQLite 3.55.0). `PRAGMA journal_mode=DELETE` gives `delete`. Typed binds work (`setLong(9007199254740993)`, `setDouble`, `setBytes`, `setNull`). `getObject` returns each value's dynamic type (`Integer`/`Long`/`Double`/`String`/`byte[]`/null). `total_changes()` and `last_insert_rowid()` work. `PreparedStatement.execute()` returns false for DDL/DML, which is the "no result columns" signal (don't call `getMetaData().getColumnCount()` on DDL: it throws "inconsistent internal state"). Spike files are in `$TMPDIR/opencode/spike60/`.
- **Emulator.** `emulator-5560` (AVD `morph0_fresh`, API 36, arm64) is up. `emulator-5554` is also connected, so **always set `ANDROID_SERIAL=emulator-5560`**. Never run anything that does `pm clear` (or connected tests, which uninstall) on the phone `ZN4227H5VV`.
- **Android SQLite facts this design relies on** (from AOSP; verified on the device by the androidTest in §10.3):
  - `SQLiteDatabase.execSQL`/`rawQuery` compile **only the first statement** of a string and silently ignore the rest. Multi-statement scripts must be split by us.
  - `rawQuery` binds strings only. Typed binds go through `rawQueryWithFactory` with a `CursorFactory` that calls `SQLiteQuery.bindLong/bindDouble/bindBlob/bindNull/bindString` and returns `SQLiteCursor(driver, editTable, query)`, the way androidx `FrameworkSQLiteDatabase.query(SupportSQLiteQuery)` does. A DML statement run this way executes when the cursor first fills (`moveToFirst`).
  - Since API 28 a database opened without an explicit journal mode gets "compatibility WAL" (`-wal`/`-shm` files kept while open). `OpenParams.setJournalMode("DELETE")` (API 28+) avoids it. On API 26–27, use `disableWriteAheadLogging()` plus `PRAGMA journal_mode=DELETE` through `rawQuery` (it returns a row; `execSQL` would throw).
  - Without `NO_LOCALIZED_COLLATORS` Android adds an `android_metadata` table to every database.
  - The default `DatabaseErrorHandler` **deletes the database file** on corruption. We pass a no-op handler.
  - `CursorWindow` is about 2 MB, so a single row bigger than that can't be read (`SQLiteBlobTooBigException` on API 28+, `IllegalStateException` before).
  - `SQLiteDatabase.setMaximumSize(bytes)` sets `PRAGMA max_page_count`. Growth past it fails with `SQLiteFullException`.
  - No `sqlite3_set_authorizer` is exposed, so statements are filtered by us (§2.3).
  - A non-WAL database has one primary connection, so every statement (including DML through `rawQueryWithFactory`) runs on it.

## 1. Mini App API (`morph0` module: `files`, `sqlite`, `StorageError`)

### 1.1 Decisions

| Question | Decision | Why |
|---|---|---|
| Where | `apps/<id>/data/files/` (Stable data), `apps/<id>/draft-data/files/` (Draft data). Paths are relative to that root, which the app sees as `""`. | Issue decision; rides along with every Draft copy and delete. |
| Wire | One `host.call` per operation, `{ timeout: 0 }`, reply `{ok:true,value}` or `{ok:false,error:{code,message,path?}}`. | Calls queue behind each other on one thread, and a timeout would leave Kotlin work running out of order. |
| Binary | Base64 on the wire (`encoding: "base64"`); JS gets a `Uint8Array`. | JSON only. |
| Size per call | **8 MiB** of file bytes per read or write call (`MAX_FILE_CALL_BYTES`). Larger files: `append` to write them, `readBytes(path, {offset, length})` to read them. No chunking protocol. | Matches the fetch body and NSH fs limits. Smallest design. |
| Quota | **100 MiB** per data folder (`FILES_QUOTA_BYTES`): every regular file under `files/`, databases and journals included. Separate from localStorage's 5 MB. At most **10,000** entries (files + directories) per folder (`MAX_FILE_ENTRIES`). | Same order as the attachments quota (100 MiB per Conversation). The entry cap bounds the usage walk. |
| Text | UTF-8. `readText` decodes with U+FFFD for bad bytes, as `TextDecoder` does. | Web-like. |
| Missing files | `readText`/`readBytes`/`stat`-less ops throw `not_found`. `stat` resolves `null`, `exists` resolves `false`, `delete` resolves `false` when nothing was there. | Common patterns need no try/catch. |
| Parents | `writeText`/`writeBytes`/`move`/`sqlite.open` create missing parent directories. `mkdir` is always recursive and is a no-op on an existing directory. | Like `mkdir -p`; fewer failures in LLM-written code. |
| `move` | Like POSIX `rename`/Node `fs.rename`: replaces an existing **file** at `to`, refuses (`exists`) an existing directory, refuses moving a directory into itself (`invalid_path`). | Familiar. |
| `delete` | File or empty directory. A non-empty directory needs `{recursive: true}` (`not_empty`). The root (`""`) can't be deleted or moved (`invalid_path`). | Safe default. |
| DB naming | `sqlite.open(name)`: `name` is a path in the file area. `.db` is appended unless it already ends in `.db`. So `open("budget")` and `open("budget.db")` both mean `budget.db`, and `open("dbs/2024")` means `dbs/2024.db`. | One rule; the database is a visible file. |
| DB files via `files` | Visible and readable (`list`, `stat`, `readBytes` for a backup/export). A `writeBytes`/`writeText`/`move`/`delete` that touches an open database's file (or a directory containing one) first **closes that connection** in the same storage-thread step; the next call on that `Database` reopens whatever is at the path (a new empty database if nothing). Names ending in `-journal`, `-wal` or `-shm` can't be written, moved to or created (`invalid_path`). | Between calls a DELETE-journal database is just its `.db` file, so this is consistent; refusing would deadlock apps that never call `close()`. The suffix rule keeps an app from planting a fake hot journal. |
| Params | Positional `?` (and `?NNN`) only; `params` is an array. Named parameters aren't supported (Android binds by index). | Platform API. |
| JS → SQL values | `null`/`undefined` → NULL. `boolean` → 1/0. `number`: a safe integer → INTEGER, else finite → REAL; NaN/±Infinity → `TypeError`. `bigint` → INTEGER (outside int64 → `RangeError`). `string` → TEXT. `Uint8Array`/`ArrayBuffer`/other `ArrayBufferView` → BLOB. `Date` → `TypeError` ("store date.getTime() or date.toISOString()"). Any other object → `TypeError` ("JSON.stringify it first"). | Predictable; no silent coercion. |
| SQL → JS values | INTEGER → `number` when within ±(2^53−1), else `bigint`. REAL → `number` (non-finite comes as `Infinity`/`-Infinity`/`NaN`). TEXT → `string`. BLOB → `Uint8Array`. NULL → `null`. `lastInsertRowid` likewise is `number` or `bigint`. | No silent precision loss; small ids stay plain numbers. |
| Wire tags | Values JSON can't carry are tagged objects: `{"$blob":"<base64>"}`, `{"$bigint":"<decimal>"}` (both directions), `{"$real":"Infinity"\|"-Infinity"\|"NaN"}` (replies only). On the Kotlin side a JSON number that is whole and within ±(2^53−1) binds as INTEGER, any other number as REAL. | JSON numbers can't tell 3 from 3.0, and JS can't either. |
| Result limits | `query`: at most **10,000 rows** and **8 MiB** of values (`MAX_SQL_ROWS`, `MAX_SQL_RESULT_BYTES`; text counts UTF-8 bytes, blobs their bytes, others 8) per call. Past either it fails with `too_large` ("add LIMIT/OFFSET"), never truncating silently. `get` reads only the first row. A single row must fit Android's ~2 MB cursor window (`too_large`, "keep big data in files"). SQL text ≤ 1,000,000 chars, ≤ 999 params, a batch ≤ 1,000 statements, ≤ 16 open databases per data folder. | Bounded memory and JSON size. |
| Transactions | `batch(statements)` runs atomically. `exec(sql)` with several statements runs them in one transaction (a single statement runs on its own, so `VACUUM` works). User SQL may **not** contain `BEGIN`/`COMMIT`/`END`/`ROLLBACK`/`SAVEPOINT`/`RELEASE` (`unsupported`). | Android tracks transactions per thread in `SQLiteSession`; letting the app open one across calls would break close and copy safety. |
| Foreign keys | ON by default (`setForeignKeyConstraintsEnabled(true)`). | Modern default; documented. |
| Errors | Thrown as `StorageError` (§3). Not written to the console. | Apps routinely handle `not_found`. Logging would make run_draft report expected errors and lead the Agent to "fix" them. |

### 1.2 `packages/contracts/bridge/morph0.d.ts` additions (verbatim; inside `declare module "morph0"`, after `location`)

Also edit the file's header comment: `"storage" (always granted)` now covers `localStorage`, `files` and `sqlite`, and "Every Bridge failure is a CapabilityError" becomes "Every Capability failure is a CapabilityError; files and sqlite throw StorageError".

```ts
  /**
   * What `files` and `sqlite` throw (always with a readable `message`):
   * - `not_found`: no file, directory or database there.
   * - `exists`: something is in the way (a file where a directory must go, a directory `move` would replace).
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
```

Update `packages/contracts/bridge/App.tsx` (the type-checked sample) with a `files`/`sqlite` section: every call with its valid shape, plus `@ts-expect-error` lines for `files.writeBytes("a", "text")`, `db.run("…", { name: 1 })` (named params) and `files.readText(1)`.

Re-vendor: `pnpm --filter @morph0/agent-tools vendor-docs` (typecheck fails while `vendored.json` is stale).

### 1.3 JS implementation: `packages/bridge/src/storage.ts`

`export function startStorage(scope: object, call: BridgeCall, maxCallBytes: number): void` is self-contained source text, like `startSms`: only its parameters and the VM's globals, with its own base64 helpers copied from `startFetch`.

- `class StorageError extends Error { code; path; constructor(code, message, path?) { name = "StorageError" } }`.
- `request(name, data, path?)`: `reply = await call(name, data)`. A rejection becomes `StorageError("io", `${name} failed`, path)`. `{ok:false,error}` becomes `StorageError(error.code, error.message, error.path)`. Otherwise it returns `reply.value`.
- Argument checks, synchronous throws inside the async function so they reject:
  - paths must be strings (`TypeError`);
  - `offset`/`length` must be non-negative safe integers (`RangeError`);
  - bytes must be `Uint8Array | ArrayBuffer | ArrayBufferView`;
  - bytes over `maxCallBytes` (and `length` over it) → `StorageError("too_large", …)` before encoding.
  - Text is not measured in JS; Kotlin checks it.
- `files.readText(p)` → `morph0.files.read {path:p, encoding:"utf8"}`.
- `readBytes(p, {offset, length})` → `{path, encoding:"base64", offset?, length?}`, then decoded.
- `writeText` → `morph0.files.write {path, data:text, encoding:"utf8", append:!!append}`. `writeBytes` sends base64 the same way.
- `list(p = "", {recursive})` → `morph0.files.list {path, recursive:!!recursive}`.
- `stat` → `morph0.files.stat`. `exists(p)` = `(await stat(p)) !== null`.
- `mkdir`/`move`/`delete` → `morph0.files.mkdir {path}` / `move {from,to}` / `delete {path, recursive:!!recursive}`.
- `sqlite.open(name)`: name must be a string. Calls `morph0.sqlite.open {db:name}` and gets `{name}`, then returns a frozen `Database` whose `db` field on every call is the returned `name`. It holds a local `closed` flag; every method on a closed one throws `StorageError("closed", "This database is closed: open it again with sqlite.open(\"<name>\")", name)` without a call.
  - `exec(sql)` → `morph0.sqlite.exec {db, sql}`.
  - `run(sql, params)` → `morph0.sqlite.query {db, sql, params:encode(params), rows:"none"}` → `{changes, lastInsertRowid}`.
  - `query` → `rows:"all"` → row objects.
  - `get` → `rows:"first"` → `rows[0]`.
  - `batch(list)` → each item a string or `{sql, params}` → `morph0.sqlite.batch {db, statements:[{sql, params}]}` → `BatchResult[]`.
  - `close()` sets `closed`, then `morph0.sqlite.close {db}`.
  - `params` must be an array or undefined (`TypeError`: "params is an array of values for ? placeholders; named parameters aren't supported").
- `decode(cell)`: `null`/number/string pass through. `{$blob}` → `Uint8Array`. `{$bigint}` → `BigInt(s)`. `{$real}` → `Number(s)`. `lastInsertRowid` is decoded the same way. Rows are built with `Object.fromEntries(columns.map((c, i) => [c, decode(row[i])]))`; `fromEntries` defines own properties, so a column named `__proto__` is safe.
- Define the exports with exactly these literal forms (the linker test scans them):
  - `Object.defineProperty(bridge.module, "files", { value: Object.freeze(files), enumerable: true });`
  - the same for `"sqlite"` and `"StorageError"`;
  - here `const bridge = (scope as { __morph0_bridge: { module: Record<string, unknown> } }).__morph0_bridge;`.

Prelude (`packages/bridge/src/prelude.ts`):
- add `source(startStorage, "function", "morph0.sqlite.query")` as source 4, with localStorage moved to 5;
- emit `(${src})(globalThis, (name, data) => __morph0_host.call(name, data, { timeout: 0 }), ${MAX_FILE_CALL_BYTES});` after `startSms` and **before** `Object.freeze(globalThis.__morph0_bridge.module)`;
- update the header comment;
- export `startStorage` from `packages/bridge/index.ts`.

## 2. Paths, isolation and SQL policy

### 2.1 Logical paths: `AppFilePaths.parse(path: String, allowRoot: Boolean): String` (Kotlin, `android/app/.../shell/AppFilePaths.kt`)

- Strip exactly one trailing `/` (`"photos/"` → `"photos"`). `""` is the root, allowed only where `allowRoot` (`list`, `stat`, `mkdir` (no-op)). Root refused for read, write, move, delete and `sqlite.open`.
- Refuse (`invalid_path`):
  - a leading `/` ("absolute paths aren't allowed: paths are relative to this Mini App's files");
  - `\`, any char < U+0020 or U+007F (NUL included);
  - an empty segment (`a//b`), `.` or `..`;
  - a segment starting with `.` (hidden names are reserved for the Host's temp files);
  - a segment over 255 UTF-8 bytes; a whole path over 1024 UTF-8 bytes; more than 32 segments.
- Write targets (write, append, `move`'s `to`, `mkdir`, `sqlite.open`) also refuse a last segment ending in `-journal`, `-wal` or `-shm`.
- Unicode is allowed and is not normalised. Case is kept (ext4/f2fs are case-sensitive).
- Messages name the path printable (control chars as `?`), never a native path: `Invalid path "../x": ".." isn't allowed; paths are relative to this Mini App's files.`

### 2.2 Confinement: `AppFileArea` (mirrors `ScopedPaths`, reuses `FileAccess`/`FileId`)

- Root `File(dataDir, "files")`. `dataDir` (`apps/<id>/data` or `draft-data`) comes only from the Host (`ViewSpec.storageDir` / the Agent call's `app` + `version`). No call can name another app: there is no syntax for it.
- **Resolve** walks every component from the root with `access.lstat` (`AndroidFileAccess` on the device, `JvmFileAccess` in tests):
  - a `LINK` or `OTHER` component → `invalid_path` ("… is a link; Mini App files never follow links");
  - a `FILE` where a directory is needed → `not_a_directory`;
  - if the root itself is a link or special file → `io`.
- **Hard links.** A regular file whose `nlink > 1` is refused for read, write and append (`invalid_path`).
- **Open-then-check.** Reads open with `FileChannel.open(path, READ, LinkOption.NOFOLLOW_LINKS)`, appends with `WRITE, APPEND, CREATE, NOFOLLOW_LINKS`. Right after opening, `access.lstat` again and require the same `dev`/`ino`, kind `FILE` and `nlink == 1`, else close and refuse. This is `JvmFileAccess.open`'s technique; `FileAccess.open` itself takes a `Logical` and stays as it is.
- **Replace** writes `.<name>.<nanoTime>.tmp` beside the target with `CREATE_NEW` + `NOFOLLOW_LINKS`, then `Files.move(tmp, target, ATOMIC_MOVE, REPLACE_EXISTING)`. Rename never follows links. An existing target that is a directory → `not_a_file`; a link → `invalid_path`. Leftover temp files (`.*.tmp`) are deleted when an area is acquired by its first user (§4.3), never listed, and counted in usage while present.
- **Delete** recurses with lstat, unlinking links themselves, never following.
- **`dataDir` gone.** If `dataDir` doesn't exist (Keep or Discard removed `draft-data`, the app was deleted), every call fails `closed` ("this version's data is gone"). The area creates `files/` only under an existing `dataDir` and never recreates `dataDir`; this mirrors `LocalStorageFiles.set`.
- Listings and stat skip names starting with `.` and skip links and special files.

### 2.3 SQL policy: `SqlScript` (pure Kotlin, `android/app/.../shell/SqlScript.kt`)

- **`split(sql): List<String>`.** A tokenizer that matches SQLite's own lexing:
  - whitespace: space, `\t`, `\n`, `\f`, `\r`;
  - comments: `-- …\n` and `/* … */` (an unterminated one runs to the end);
  - quoted text: `'…'` (`''` escape), `"…"` (`""`), `` `…` `` and `[…]`.
  - Statements end at `;`. A statement whose leading keywords are `CREATE [TEMP|TEMPORARY] TRIGGER` ends only at a `;` whose previous token is `END`, as `sqlite3_complete` does.
  - Empty and comment-only statements are dropped; the rest are returned trimmed, without the `;`.
- **`check(statement)`.** The first keyword (after comments and whitespace, upper-cased) decides:
  - `ATTACH`, `DETACH` → `unsupported` ("Mini Apps can't attach other databases: open each with sqlite.open").
  - `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE` → `unsupported` ("use db.batch([...]), or exec with several statements, for a transaction").
  - `VACUUM` whose tokens include `INTO` → `unsupported`.
  - `PRAGMA` → parse `PRAGMA [main.]name [= value | (value)]`.
    - A schema other than `main` → `unsupported`.
    - Allowed to read **or set**: `user_version`, `application_id`, `foreign_keys`, `defer_foreign_keys`, `recursive_triggers`.
    - Allowed only **without a value**: `table_info`/`table_xinfo`/`index_list`/`index_info`/`index_xinfo`/`foreign_key_list`/`foreign_key_check`/`integrity_check`/`quick_check` (these take a parenthesised argument, which is allowed), `table_list`, `page_count`, `page_size`, `freelist_count`, `optimize`.
    - Everything else (`journal_mode`, `max_page_count`, `writable_schema`, `schema_version` writes, `temp_store_directory`…) → `unsupported` with the list.
  - Anything else passes. `EXPLAIN …` passes (it doesn't execute).
- **Why this is enough.**
  - Android runs only the first statement of each string we hand it, and our check reads the first keyword the same way SQLite does. So a piece is either what we checked or nothing.
  - The real escapes are `ATTACH` (any path) and `VACUUM INTO` (writes a file anywhere). The PRAGMA allowlist protects the journal mode and the quota cap.
  - `load_extension` is off in Android's SQLite.
- **Uses.** `run`/`query`/`get`/each batch item need exactly one statement, else `unsupported` ("one statement per call: use exec or batch for several"). `exec` takes one or more.

## 3. Errors

- Kotlin: `class StorageError(val code: String, message: String, val path: String? = null) : Exception(message)` in `AppFilePaths.kt`. Codes: the 12 in §1.2 plus **`busy`** (Agent calls only: that version is running).
- Contracts (`packages/contracts/src/app-data.ts`, new):
  - `export type StorageErrorCode = …` (the 13);
  - `export const STORAGE_ERROR_CODES`;
  - the constants of §1.1: `FILES_QUOTA_BYTES = 100 * 1024 * 1024`, `MAX_FILE_CALL_BYTES = 8 * 1024 * 1024`, `MAX_FILE_ENTRIES = 10_000`, `MAX_SQL_ROWS = 10_000`, `MAX_SQL_RESULT_BYTES = 8 * 1024 * 1024`, `MAX_SQL_LENGTH = 1_000_000`, `MAX_SQL_PARAMS = 999`, `MAX_SQL_BATCH = 1000`, `MAX_OPEN_DATABASES = 16`, `MAX_APP_PATH_BYTES = 1024`;
  - the Agent limits `MAX_AGENT_READ_BYTES = 64 * 1024`, `MAX_AGENT_READ_BASE64_BYTES = 48 * 1024`, `MAX_AGENT_LIST = 500`, `MAX_AGENT_SQL_ROWS = 100`, `MAX_AGENT_SQL_TEXT = 16 * 1024`, `MAX_AGENT_WRITE_CHARS = 1_048_576`;
  - the `AppData` seam (§8).
  - Export from `packages/contracts/src/index.ts` (or wherever `apps.ts` is re-exported). Kotlin mirrors the numbers in `AppStorageLimits` (an `object` in `AppFileArea.kt`), with a comment naming the TS file, as `LocalStorageFiles.QUOTA_BYTES` does.
- `host-calls.json` `$defs`:
  - `storageErrorCode` (enum of the 13);
  - `storageError` (`{code, message, path?}`, `additionalProperties:false`);
  - `storageFailure` (`{ok: const false, error: storageError}`);
  - `appFilePath` (`{type:"string", maxLength: 4096}`: **deliberately permissive**, so a bad path reaches Kotlin and gets a clear `invalid_path` instead of a schema rejection);
  - `sqlParam` (`oneOf`: null, number, string, boolean, `{$blob: string /^[A-Za-z0-9+/]*={0,2}$/}`, `{$bigint: string /^-?[0-9]{1,19}$/}`);
  - `sqlCell` (null, number, string, `$blob`, `$bigint`, `{$real: enum ["Infinity","-Infinity","NaN"]}`);
  - `sqlResult` (`{columns: string[], rows: sqlCell[][], changes: integer ≥0, lastInsertRowid: number | $bigint}`);
  - `fileInfo` (`{name, path, type: enum file|directory, size: integer ≥0, modified: number}`).
- JS: `StorageError` from `morph0` (§1.3). Kotlin exceptions never reach JS: storage handlers catch everything.
  - `StorageError` → `{ok:false,error}`.
  - `IOException` → `io` ("Couldn't read/write \"<path>\"").
  - `SecurityException` → `io`.
  - A malformed request (wrong types: only a Mini App calling `host.call` itself can send one) throws `IllegalArgumentException` → the router's generic reject, which JS maps to `io`.
- SQLite messages are passed through, cut to 500 chars, with any occurrence of the area's absolute path replaced by its logical name.
- Agent-facing messages (Kotlin, `AppFileCalls.kt`), reusing `runtime.writeData`'s wording:
  - "No Mini App with id X." (`not_found`)
  - "This Mini App has no Draft." (`not_found`)
  - "This version is running. Close it or wait for its preview run to end, then try again." (`busy`)
  - "No database notes.db in the Draft data: list the files with app_files, or CREATE a table to make one." (`not_found`)
  - plus the area's own messages.

## 4. Kotlin

### 4.1 Files (all in `android/app/src/main/java/dev/morph0/shell/` unless noted)

| File | Contents |
|---|---|
| `AppFilePaths.kt` | `StorageError`, `object AppFilePaths { fun parse(path: String, allowRoot: Boolean, writeTarget: Boolean = false): String; fun dbPath(name: String): String }`. |
| `AppFileArea.kt` | `object AppStorageLimits { … }`; `class AppFileArea(val dataDir: File, private val access: FileAccess, private val limits: AppStorageLimits.Values = AppStorageLimits.DEFAULT)`. Data: `val root`, `var usage: Long`, `var entries: Int` (measured by `measure()`). Methods: `readText(path)`, `readBytes(path, offset, length)`, `write(path, bytes, append)`, `list(path, recursive): List<FileInfo>`, `stat(path): FileInfo?`, `mkdir(path)`, `move(from, to)`, `delete(path, recursive): Boolean`, `dbFile(name, create: Boolean): File`, `adjust(bytesDelta, entriesDelta)`, `cleanTemps()`. `var beforeChange: (String) -> Unit` is called with a logical path before any write, move or delete that touches it, so the owner closes affected connections. `data class FileInfo(name, path, type, size, modified)`. `Values` is a small data class so tests can inject a tiny quota. |
| `SqlScript.kt` | `object SqlScript { fun split(sql: String): List<String>; fun check(statement: String) }` (§2.3). |
| `SqlEngine.kt` | Engine-agnostic types: `sealed interface SqlValue { object Null; data class Integer(val v: Long); data class Real(val v: Double); data class Text(val v: String); class Blob(val v: ByteArray) }`; `enum class RowMode { ALL, FIRST, NONE }`; `data class ResultLimits(val mode: RowMode, val maxRows: Int, val maxBytes: Long)`; `class StatementResult(val columns: List<String>, val rows: List<List<SqlValue>>, val changes: Long, val lastInsertRowid: Long)`; `class SqlCancel { fun cancel(); internal var onCancel }`; `interface SqlEngine { fun open(file: File): SqlConnection }`; `interface SqlConnection : Closeable { fun statement(sql: String, params: List<SqlValue>, limits: ResultLimits, cancel: SqlCancel): StatementResult; fun <T> transaction(work: () -> T): T; fun setMaxBytes(bytes: Long); val isOpen: Boolean }`. Engines map their own exceptions to `StorageError` (`quota`/`too_large`/`closed`/`sqlite`). |
| `AndroidSqlEngine.kt` | `object AndroidSqlEngine : SqlEngine` over `android.database.sqlite` (§4.2). The only file that imports `android.database`/`android.os.CancellationSignal`. |
| `AppStorage.kt` | `class AppStorage(val executor: ExecutorService, private val io: Executor, val lock: ReentrantLock, private val engine: SqlEngine, private val access: FileAccess, private val limits: …)`; `internal class AppDataAreas` (registry, storage thread only); `class Area(val files: AppFileArea, val dbs: LinkedHashMap<String, SqlConnection>, var users: Int)`; `class ViewStorage(storage, dataDir)` (one per view: the 12 call handlers, `close()`); `fun <T> AppStorage.withArea(dataDir: File, work: (Area) -> T): T` for Agent calls. |
| `StorageWire.kt` | Wire encode/decode: `fun params(list: Any?): List<SqlValue>`, `fun cell(v: SqlValue): Any?` (Mini App cells with `$blob`), `fun agentCell(v: SqlValue): Any?` (blobs as `{"$bytes": n}`), `fun result(r: StatementResult): Map<String, Any?>`, `ok(value)`, `failure(e: StorageError)`. Uses `java.util.Base64`, never `android.util.Base64` (stubbed on the JVM). |
| `MiniAppCalls.kt` | `miniAppRouter(storageDir, io, network, sensors, location, sms, storage: ViewStorage? = null)`: when `storage != null`, registers the 12 `morph0.files.*`/`morph0.sqlite.*` calls (`router.register(name) { data, reply -> storage.handle(name, data, reply::resolve) }`). |
| `AppFileCalls.kt` | `registerAppFileCalls(router, store: HostFileStore, storage: AppStorage, usesStorage: (File) -> Boolean)`: `appData.list/read/write/delete/sql` (§8). |
| `NshMiniAppScreen.kt` | Constructor gains `storage: AppStorage? = null`. `create()` makes `val viewStorage = storage?.view(spec.storageDir)` and passes it to `miniAppRouter`. `View` keeps it, and `destroy()` calls `viewStorage?.close()` **before** `bridge?.close()`. |
| `HostFileStore.kt` | Constructor gains `val appDataLock: ReentrantLock = ReentrantLock()`. `copy`, `move` and `remove` run inside `appDataLock.withLock` when any path argument is `apps` or starts with `apps/`. |
| `ExecutionWorkspace.kt` | Constructor gains `appDataLock: ReentrantLock = ReentrantLock()`. `swap()` runs inside `appDataLock.withLock`. |
| `MainActivity.kt` | `private val storage: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "morph0-storage") }`. `val appData = AppStorage(storage, io, store.appDataLock, AndroidSqlEngine, AndroidFileAccess)`. Pass `appData` to `NshMiniAppScreen`, `store.appDataLock` to `ExecutionWorkspace`, and `registerAppFileCalls(router, store, appData, screen::usesStorage)`. In `onDestroy`, after `miniApps.destroy()` and `hiddenRuns.destroy()`, call `storage.shutdown()` (not `shutdownNow`: the queued releases close the databases; the closed views' queued calls are refused at once). |
| `android/runtime/.../MiniAppGrants.kt` | Add the 12 names to `CALLS["storage"]`. |

### 4.2 `AndroidSqlEngine.open(file)`

**API ≥ 28**:

```kotlin
SQLiteDatabase.openDatabase(file, SQLiteDatabase.OpenParams.Builder()
    .addOpenFlags(SQLiteDatabase.CREATE_IF_NECESSARY or SQLiteDatabase.NO_LOCALIZED_COLLATORS)
    .setErrorHandler { }            // never delete a damaged file
    .setJournalMode("DELETE")
    .setSynchronousMode("FULL")
    .build())
```

**API 26–27:** `SQLiteDatabase.openDatabase(file.path, null, OPEN_READWRITE or CREATE_IF_NECESSARY or NO_LOCALIZED_COLLATORS, { })`, then `disableWriteAheadLogging()`, then `rawQuery("PRAGMA journal_mode=DELETE", null).use { it.moveToFirst() }`.

**Both:** `setForeignKeyConstraintsEnabled(true)`.

**`statement(sql, params, limits, cancel)`:**
- Build an `android.os.CancellationSignal` and wire `cancel.onCancel = signal::cancel`.
- `before = longForQuery("SELECT total_changes()")`.
- `cursor = db.rawQueryWithFactory({ _, driver, editTable, query -> bind(query, params); SQLiteCursor(driver, editTable, query) }, sql, null, null, signal)`.
  - `bind`: `bindNull`/`bindLong`/`bindDouble`/`bindString`/`bindBlob` at 1-based indexes.
  - More params than placeholders: Android's `IllegalArgumentException` → `sqlite`.
- **Always `cursor.moveToFirst()`**, which executes DML (and RETURNING).
- Unless the mode is `NONE`, read rows by `getType`. Stop after one row for `FIRST`. For `ALL`, exceeding `maxRows` or `maxBytes` → `too_large`.
- Then `changes = total_changes() − before` and `lastInsertRowid = longForQuery("SELECT last_insert_rowid()")`.
- Exception mapping:
  - `SQLiteFullException` → `quota` ("This Mini App's files and databases would pass 100 MiB.");
  - `SQLiteBlobTooBigException` (check with `Build.VERSION.SDK_INT >= 28 && e is …`) or an `IllegalStateException` from the cursor window → `too_large` ("a row over ~2 MB: keep big data in files");
  - `android.os.OperationCanceledException` → `closed`;
  - `SQLiteDatabaseCorruptException`/`SQLiteNotADatabaseException` → `sqlite` ("… is damaged or isn't a SQLite database");
  - other `SQLiteException` → `sqlite` (its message).

**Other methods:**
- `transaction(work)`: `beginTransaction()`; `work()`; `setTransactionSuccessful()`; `endTransaction()` in `finally` (rolls back on throw).
- `setMaxBytes(b)`: `db.setMaximumSize(b)`.
- `close()`: `db.close()`.

**Journal mode: DELETE, justified.** Between calls a database is exactly its `.db` file: no `-wal`/`-shm` kept beside it and no empty `-journal`, which TRUNCATE leaves. So a recursive copy or delete of the data folder is always consistent once no statement is running, whether or not a connection is still open. WAL would keep committed data in `-wal` while open, so copying the `.db` alone loses data (it would need a checkpoint, plus closing, before every copy). TRUNCATE leaves a zero-length `-journal` in every listing. DELETE costs a little write speed, which Mini App workloads don't notice.

### 4.3 Threads, connection lifecycle and quota

- **One dedicated thread, `morph0-storage`**, runs every Mini App `files.*`/`sqlite.*` call and every Agent `appData.*` call. Single-threaded, so the registry, usage counters and SQLite sessions need no further locking, and calls run in the order made. A long query never blocks the Host's `io` queue (conversation saves).
- **`AppDataAreas`** (storage thread only) maps the canonical `dataDir` path to an `Area` with `users` refcount, the `AppFileArea` and the open connections by logical db path.
  - `acquire(dir)`: on 0 → 1, build the area, `cleanTemps()` and `measure()` (walk with lstat; usage = sum of regular-file sizes; entries = count).
  - `release(dir)`: on 1 → 0, close every connection and drop the entry.
  - Views sharing a folder (a shown Draft and run_draft's hidden view) share one area: one connection per database file and one usage count, so nothing drifts.
  - Nothing else writes into a folder while it is acquired. Agent writes are refused while a view uses it. Host copies into `draft-data` only happen when no Draft view exists (`startDraft` and Python's first commit need "no Draft"; reset closes the Draft view first). So the cached usage stays right.
- **`ViewStorage.handle(name, data, reply)`** runs `storage.executor.execute { reply(lock.withLock { process(name, data) }) }`. `process`:
  1. If `closed` → `closed`.
  2. On first use, `areas.acquire(dataDir)` and set `acquired` (lazy: a view that never uses files never walks).
  3. Run the operation, catching per §3.
- **SQLite calls in `ViewStorage`:**
  - `area.connection(dbPath)`: open lazily, at most 16 per area, `quota` past that. `sqlite.open` creates the file (+1 entry, refused at the entry cap) and its parent directories.
  - Before each SQL call: `conn.setMaxBytes(limits.quota - (area.usage - dbFile.length()))`.
  - After it: `area.adjust(dbFile.length() + journalLength - before, 0)`. The journal is normally gone after the call, so its length is 0.
  - `exec`: `SqlScript.split` + `check` each. One statement runs as is; several run in `conn.transaction { … }` (rows discarded, `RowMode.NONE`).
  - `query`: one statement, its `rows` mode.
  - `batch`: each item one statement, all in `conn.transaction`; returns each `StatementResult`.
  - `close`: close and drop that connection.
  - The current call's `SqlCancel` is kept in an `AtomicReference` so `close()` can cancel it from the UI thread.
- **`files.*` calls** go through `AppFileArea` with `beforeChange = { p -> area.closeUnder(p) }`, which closes the connections whose path equals `p` or is under `p/`.
- **`ViewStorage.close()`** (UI thread, from `View.destroy()`, synchronous and non-blocking):
  1. `if (!closed.compareAndSet(false, true)) return`.
  2. `inFlight.get()?.cancel()`.
  3. `val released = CountDownLatch(1)`; `storage.executor.execute { try { if (acquired) lock.withLock { areas.release(dataDir) } } finally { released.countDown() } }`.
  4. `io.execute { released.await(10, SECONDS) }`.
  - Step 3 runs after any call already queued, and those calls see `closed` and are refused without touching disk.
  - Step 4 is a barrier: `runtime.close` answers only after `destroy()` returned. Every later Host file operation the Host makes (Keep's/Discard's/delete's `files.remove`, `startDraft`'s copy) is queued on `io` behind the barrier. So **the view's connections are closed before any Draft copy, Keep, Discard, reset or delete**, as the issue asks.
  - The 10 s cap only matters if SQLite ignores the cancel; the lock (§4.4) still keeps the folder consistent then.
- **Quota enforcement:**
  - files: before a write, `projected = usage − (append ? 0 : oldSize) + newBytes`; over the quota → `quota`, nothing written. New files and directories count toward the 10,000-entry cap.
  - SQLite: the `max_page_count` cap above; growth past it fails `SQLITE_FULL` → `quota`, and SQLite rolls the statement (or the whole batch) back.
  - A rollback journal exists only during a call, so a database can briefly use up to about twice its size on disk. Accepted, and recorded in the ADR.
  - Usage is kept exact: every write, delete, move and SQL call adjusts it.

### 4.4 Ordering with `io` (Draft copy while Stable is open)

- **The problem.** A background turn can start a Draft (copy `data` → `draft-data` on `io`) while the Stable view is writing `data/files` on `morph0-storage`. Without coordination the copy could catch a half-written temp file or a database mid-transaction.
- **The fix.** One `ReentrantLock`, owned by `HostFileStore.appDataLock`.
  - Every storage call holds it for exactly one operation (a whole batch or exec included). No transaction or temp file outlives a call.
  - `HostFileStore.copy/move/remove` of `apps/…` paths and `ExecutionWorkspace.swap` hold it on `io`.
  - So a copy sees each storage operation either complete or not started, and a DELETE-journal database is consistent between operations.
- **No deadlock.** The storage thread never waits on `io` or the UI. `io` waits on the storage thread only in the close barrier, without holding the lock. The UI thread never takes it.

### 4.5 JVM testing of SQLite (decision)

- **No Robolectric.** It isn't cached, is heavy, and its SQLite shadows wouldn't prove Android's behaviour anyway.
- **Unit tests** run the engine-agnostic code over `SqlEngine`, using a test-only `JdbcSqlEngine` (`android/app/src/test/java/dev/morph0/shell/JdbcSqlEngine.kt`) on `org.xerial:sqlite-jdbc:3.55.0.0`:
  - add `sqliteJdbc = "3.55.0.0"` and `sqlite-jdbc = { module = "org.xerial:sqlite-jdbc", version.ref = "sqliteJdbc" }` to `android/gradle/libs.versions.toml`, and `testImplementation(libs.sqlite.jdbc)` to `android/app/build.gradle.kts`.
  - It applies the same open settings (`PRAGMA journal_mode=DELETE`, `foreign_keys=ON`).
  - `setMaxBytes` runs `PRAGMA max_page_count`.
  - `statement` uses `PreparedStatement` with typed setters; `execute()` returning true means rows (via `getObject`).
  - `SqlCancel` maps to `Statement.cancel()`.
  - `SQLiteException` with result code `SQLITE_FULL` → `quota`, others → `sqlite`.
- **On the device**, `AndroidSqlEngine` itself is checked by an instrumented test (§10.3), with the platform runner as in `:runtime`. Add to `android/app/build.gradle.kts`: `defaultConfig { testInstrumentationRunner = "android.test.InstrumentationTestRunner" }`, `useLibrary("android.test.runner")`, `useLibrary("android.test.base")`. The e2e script (§10.4) covers it too.

## 5. Capabilities and grants

- No new Capability, no consent prompt. `CapabilityGate` is untouched: storage never asks.
- `MiniAppGrants.CALLS["storage"]` += `morph0.files.read`, `morph0.files.write`, `morph0.files.list`, `morph0.files.stat`, `morph0.files.mkdir`, `morph0.files.move`, `morph0.files.delete`, `morph0.sqlite.open`, `morph0.sqlite.exec`, `morph0.sqlite.query`, `morph0.sqlite.batch`, `morph0.sqlite.close`.
- `MiniAppGrantsTest`: update the expected storage list. The "every `morph0.*` call belongs to a Capability" and "fs stays empty" assertions must still pass. Its schema-driven check, if it reads `host-calls.json`, covers the new names automatically.
- `host/nsh.json` (the Host view's grants): add `"appData.*"` to `capabilities.host` for the Agent calls of §8.

## 6. Linker

- `native/compiler/src/link.rs`: `pub const MORPH0_EXPORTS: &[&str] = &["CapabilityError", "StorageError", "files", "location", "sensors", "sms", "sqlite"];` (comment unchanged).
- `link_tests.rs`: the existing prelude-scan test now finds the three new `Object.defineProperty(bridge.module, …)`. Add `morph0_storage_imports_link`: `import { files, sqlite, StorageError } from "morph0"; import type { Database, Row, FileInfo } from "morph0";` in `App.tsx` builds with no errors, and the output reads them from `__morph0_bridge.module`. Type-only imports must not trip `check_morph0_export`; if they do, the type import is erased before linking in the real pipeline, so assert what the pipeline actually does and record it.
- Rebuild and test with `scripts/build-compiler.sh --test` (it runs `cargo test --release --locked` in `native/compiler`, then builds the `.so`).
- Fake builder: no change (it accepts any `morph0` import name). Note it in the handoff.

## 7. Draft lifecycle

- **What already works.**
  - `startDraft` copies `data` (with `files/`) to `draft-data`. Keep removes `draft-data` and never touches `data`. Discard removes `draft-data`. Reset copies again. Delete removes `apps/<id>`. Python's first commit copies `data` → `draft-data`.
  - No TS change is needed in `app-store.ts`.
- **What must close first.**
  - The Draft view (shown or hidden) before Keep/Discard/reset: `withDraftStopped` closes a shown Draft, `ViewStorage.close()` releases, and the `io` barrier orders it.
  - Delete from the launcher calls `runtime.close` first (`Launcher.tsx:66–86`).
  - A Stable view may stay open during `startDraft`'s copy; the lock makes that copy consistent (§4.4).
  - A run_draft hidden view still running during Keep/Discard (a pre-existing edge): its later calls find `draft-data` gone and fail `closed`, never recreating it.
- **Tests proving Draft writes never reach Stable:**
  - Kotlin `ViewStorageTest`: two `ViewStorage`s on `data` and `draft-data` (copied with `copyRecursively` after Stable wrote a file and a database). Draft writes, appends, deletes, inserts and drops a table. `data/files` is byte-identical before and after. The reverse direction holds too.
  - `HostFileStoreTest`:
    - `copy("apps/a/data", "apps/a/draft-data")` blocks while another thread holds `appDataLock`, and finishes after it's released.
    - Nested `files/notes.db` and `files/x/y.txt` are copied byte for byte.
    - `remove("apps/a/draft-data")` deletes them.
  - TS `packages/app-store/test/app-store.test.ts`: with the fake `HostFiles`, `data/files/notes.db` and `data/files/photos/a.jpg` are in `draft-data` after `startDraft`. After Keep, `data/files` is unchanged and `draft-data` is gone. Discard and `resetDraftData` behave likewise.
  - e2e §10.4 steps 2, 4 and 6.

## 8. Agent tools

### 8.1 Decisions

- **Two tools, `app_files` and `app_sql`**, both flat schemas with an `op` enum where needed, like `run_command`. This keeps the prompt small (the 10k-token test). Five separate tools would add about 1k characters.
- **`version` is required** (`"draft" | "stable"`), exactly as in `read_data`/`write_data`, whose semantics this matches ("the same way write_data does"):
  - `draft` is the Draft data and needs a Draft;
  - `stable` is the persistent data, including seed data for an app that has only a Draft.
  - The descriptions say: use draft while a Draft exists for what the preview sees; use stable for data the user keeps.
- **Refusal.**
  - `write`, `delete` and `app_sql` are refused (`busy`) while `usesStorage(dir)`, checked on the UI thread before enqueueing, as `runtime.writeData` does.
  - `list` and `read` are allowed even then: they run on the storage thread between the view's operations and are consistent.
  - `app_sql` counts as a write, since a statement's effect can't be told in advance.
- **Locks.** `write`/`delete`/`app_sql` take the turn's edit lock (`editing(app)`) like `write_data`. `list`/`read` don't.
- **Limits.**
  - read returns at most 64 KiB of UTF-8 text from `offset`, cut back to a whole character. Invalid UTF-8 → error "isn't UTF-8 text: read it with encoding base64".
  - base64 returns at most 48 KiB of raw bytes.
  - list returns at most 500 entries.
  - sql returns at most 100 rows and 16 KiB of text, with a note when cut.
  - write takes at most 1,048,576 chars of `content`.
  - Binary: `encoding: "base64"` for read and write. SQL blobs show as `{"$bytes": N}`; use `hex(col)` or `length(col)` in SQL to look inside.
- **Database creation.** `app_sql` on a database file that doesn't exist creates it only if some statement starts with `CREATE`, else `not_found`, so a typo doesn't leave junk files.
- **SQL shape.** `app_sql` `sql` may hold several statements when `params` is absent; they run in one transaction. With `params`, exactly one statement. The result is the last statement's rows (if it returned columns) or its `changes`/`lastInsertRowid`. The same `SqlScript.check` policy applies.
- **Python.** `execute_python` does **not** see app files. `WorkspaceScope` mounts code only by design, and data access stays behind these two audited tools. Recorded in the ADR.

### 8.2 Schemas (`packages/contracts/src/tools.ts`)

```ts
// AgentToolParams
app_files: { app: string; version: Version; op: "list" | "read" | "write" | "delete"; path?: string; content?: string;
             encoding?: "utf8" | "base64"; append?: boolean; offset?: number; recursive?: boolean };
app_sql: { app: string; version: Version; db: string; sql: string; params?: (string | number | boolean | null)[] };
```

- `app_files` description: "List, read, write or delete a Mini App's own files (its `files` area, databases included). version draft is the Draft data (needs a Draft), stable the persistent data. op list: path (default the root), every level. op read: path, up to 64 KB of text from offset (bytes); encoding base64 for binary (48 KB). op write: path and content (encoding utf8 or base64), append to add to the end. op delete: path, recursive for a non-empty directory. write and delete are refused while that version is running."
- Parameters:
  - `{ app, version, op: { enum: [...] }, path: { type: "string", maxLength: 1024 }, content: { type: "string", maxLength: MAX_AGENT_WRITE_CHARS }, encoding: { enum: ["utf8","base64"] }, append: { type: "boolean" }, offset: { type: "integer", minimum: 0 }, recursive: { type: "boolean" } }`;
  - required `["app","version","op"]`;
  - `path` is required for read/write/delete and `content` for write, checked in `execute` with clear errors.
- `app_sql` description: "Run SQL on one of a Mini App's SQLite databases (db: its file, \".db\" added if missing; app_files list shows them). Several ;-separated statements without params run in one transaction; with params, one statement with ? placeholders. Returns the last statement's rows (100 at most) or its change count. No ATTACH, BEGIN/COMMIT or PRAGMAs outside the safe few. Refused while that version is running."
- Parameters: `{ app, version, db: { type:"string", minLength:1, maxLength:1024 }, sql: { type:"string", minLength:1, maxLength: MAX_SQL_LENGTH }, params: { type:"array", maxItems: MAX_SQL_PARAMS, items: { type: ["string","number","boolean","null"] } } }`, required `["app","version","db","sql"]`.
- Add both names to `AGENT_TOOL_NAMES`/`AGENT_TOOLS` and to every exhaustive map (TS will flag them: `LABELS`, cards).

### 8.3 Contracts seam `AppData` (`packages/contracts/src/app-data.ts`)

```ts
export type AppDataEntry = { path: string; type: "file" | "directory"; size: number; modified: number };
export type AppDataList = { entries: AppDataEntry[]; truncated: boolean };
export type AppDataRead = { data: string; encoding: "utf8" | "base64"; size: number; offset: number; bytesRead: number };
export type AgentSqlCell = null | number | string | { $bigint: string } | { $real: string } | { $bytes: number };
export type AppSqlResult = { columns: string[]; rows: AgentSqlCell[][]; truncated: boolean; changes: number; lastInsertRowid: number | { $bigint: string } };
/** A Mini App's files and databases for the Agent, behind Kotlin's appData.* calls. Failures throw an Error with the Agent-facing message. */
export interface AppData {
  list(app: string, version: Version, path?: string): Promise<AppDataList>;
  read(app: string, version: Version, path: string, options: { encoding: "utf8" | "base64"; offset?: number }): Promise<AppDataRead>;
  write(app: string, version: Version, path: string, content: string, options: { encoding: "utf8" | "base64"; append?: boolean }): Promise<void>;
  delete(app: string, version: Version, path: string, recursive?: boolean): Promise<boolean>;
  sql(app: string, version: Version, db: string, sql: string, params?: (string | number | boolean | null)[]): Promise<AppSqlResult>;
}
```

- **Fake** `packages/contracts/src/fakes/app-data.ts` `FakeAppData implements AppData`:
  - in-memory files per `app/version` (`Map<string, Uint8Array>`);
  - the same path rules in a simplified form (refuse `..`, leading `/`);
  - `running: Set<string>` (`"<app>/<version>"`) to play `busy`;
  - `sqlScript: Partial<AppSqlResult>[]` queue plus `sqlRequests` recorded.
  - Export it from `fakes/index.ts`, with small tests in `packages/contracts/test/fakes.test.ts`.
- **Host** `host/app-data.ts` `createAppData(call: HostCall): AppData` maps to the calls below. `{ok:false,error}` throws `new Error(error.message)`. Pass `appData` through `host/services.ts` and add it to `createAgentTools` in `host/agent.ts`.
- **Agent tools deps:** `appData?: AppData`. Without it both tools throw "Mini App files aren't available on this Host."

### 8.4 Host calls (`host-calls.json`, `from: "host"`, `owner: "android-shell"`; replies `oneOf [{ok: true, value}, storageFailure]`)

| Call | Request | `value` |
|---|---|---|
| `appData.list` | `{app, version, path?: appFilePath}` | `{entries: [{path, type, size, modified}], truncated: boolean}` (recursive, sorted, ≤ 500) |
| `appData.read` | `{app, version, path, encoding, offset?: integer ≥0}` | `{data, encoding, size, offset, bytesRead}` |
| `appData.write` | `{app, version, path, content, encoding, append: boolean}` | `null` |
| `appData.delete` | `{app, version, path, recursive: boolean}` | `boolean` |
| `appData.sql` | `{app, version, db, sql, params?: (string\|number\|boolean\|null)[]}` | `{columns, rows, truncated, changes, lastInsertRowid}` (agent cells) |

Kotlin `registerAppFileCalls` checks on the UI thread:
1. `app` matches `APP_ID` and ≤ 40 chars, else `IllegalArgumentException`.
2. `dir = store.resolve("apps/$app/${draft ? "draft-data" : "data"}")`.
3. For write, delete and sql, `usesStorage(dir)` → `busy`.

Then on the storage executor, `lock.withLock`:
- `apps/$app/app.json` missing → `not_found`;
- draft without `apps/$app/draft` → `not_found`;
- `stable`: `dir.mkdirs()`, as `LocalStorageFiles.update` does, so seed data works for a Draft-only app;
- `storage.withArea(dir) { … }` (acquire, work, release: connections close at the end unless a view also holds the area).

### 8.5 Tool implementations (`packages/agent-tools/src/tools.ts`) and cards

- **`app_files`**:
  - list → lines `path/` or `path  <size> B` (≤ 500, "… more: list a subdirectory" when truncated). Empty → "No files in the <version> data yet."
  - read → the text, plus a trailing note `[bytes offset–end of size; read on with offset N]` when not at the end. base64 → `base64:` + data with the same note.
  - write → "Wrote/Appended `path` (N bytes) in <app>'s Draft data|persistent data."
  - delete → "Deleted `path`." / "Nothing at `path`."
  - `details: { app, version, op, path, bytes?, deleted? }`.
- **`app_sql`**:
  - rows → a JSON array of row objects, one per line, cut at `MAX_AGENT_SQL_TEXT` with "(first N of M rows shown; add LIMIT/OFFSET)", or "(more rows: add LIMIT/OFFSET)" when `truncated`.
  - no columns → "OK: N rows changed (last insert rowid R)."
  - `details: { app, version, db, rows?: number, changes?: number }`.
- **`LABELS`**: `app_files: "App files"`, `app_sql: "Ran SQL"`.
- **`cards.ts` `runningCard`**:
  - `app_files` → `Listing app files…` / `Reading ${path}…` / `Writing ${path}…` / `Deleting ${path}…`;
  - `app_sql` → `Running SQL on ${code(db)}…`;
  - add both to the "no Mini App card" exclusion beside `execute_python`/`run_command`.
- **`doneCard`**:
  - `app_files`: `Listed the ${version} files` / `Read ${path}` / `Wrote ${path} in Draft data|persistent data` / `Deleted ${path}`;
  - `app_sql`: `Ran SQL on ${db}: N rows` or `: N changed`;
  - `problem: false`, `app: null`.
- `failedLabel` gets a case for each.

## 9. Docs

- **`morph0.d.ts`** (§1.2), re-vendored (`pnpm --filter @morph0/agent-tools vendor-docs`).
- **`packages/agent-tools/src/instructions.ts`:**
  - `MINI_APP_RULES` "Data:" line becomes: "- Data: small settings and short lists in `localStorage` (5 MB, synchronous strings); documents, images, exports and anything binary or large in `files` from `morph0`; records the app queries, filters, sorts or that grow past a few hundred in a SQLite database (`sqlite.open`, values bound with `?`). All are private to the app, need only \"storage\", and share 100 MiB (files and databases). Create tables with `CREATE TABLE IF NOT EXISTS` and keep a schema version in `PRAGMA user_version`. The Draft runs on a copy of the real data, and once kept, the new Stable runs on the real data itself. Keep data formats backward compatible, or migrate old data when the app loads, so a new version keeps the user's entries: read old keys, files and tables, add fields or columns with defaults, never rename or drop one without moving its data, and never clear the user's data. Before changing a format, read the Stable's data (read_data, app_files, app_sql)."
  - `RULES` item 6: "Use read_logs to inspect console output and read_data, app_files and app_sql to inspect stored data."
  - `RULES` item 7 starts: "When the user asks to add, import, update, or remove app records, use read_data/write_data for localStorage and app_files/app_sql for files and databases." The rest is unchanged.
  - The `<bridge>` sentence becomes "What a Mini App reaches beyond NSH: `localStorage` and `fetch` as on the web, and the `morph0` module (files, sqlite, sms, sensors, location)."
  - Update `packages/agent-tools/test/instructions.test.ts` substrings. Keep the 10k-token and `<files>` budget tests; log the new length.
- **New ADR `docs/adr/0006-mini-app-files-and-sqlite.md`** (ADR-FORMAT: title + 1–3 sentences, then Considered Options and Consequences):
  - **Decision:**
    - a Bridge-owned file area at `data/files/` with logical paths and a 100 MiB quota;
    - databases are files in it, on Android's platform SQLite with the DELETE rollback journal;
    - all of it runs on one storage thread, holding the app-data lock per operation that Host copies, moves and removes of `apps/` also take;
    - connections close when the view closes, behind an `io` barrier;
    - the Agent reaches the same area through `app_files`/`app_sql`.
  - **Considered options:**
    - NSH's own `fs` grant on `${dataDir}`: no confinement to `files/`, no quota, invisible to the Agent's tools and the Host's ordering.
    - WAL: needs a checkpoint and close before every copy.
    - A bundled SQLite (requery) or sql.js/wasm: APK size, memory.
    - Robolectric for tests: heavy, and it doesn't prove platform behaviour (sqlite-jdbc behind an interface plus an instrumented test instead).
    - Running storage on `io`: simplest ordering, but long queries would stall the Host's saves.
  - **Consequences:**
    - transient journal space outside the quota (up to the database's size during a write);
    - user SQL is filtered (no ATTACH, transaction statements, VACUUM INTO, or PRAGMAs outside an allowlist);
    - no named parameters;
    - rows ≤ ~2 MB;
    - Python can't see app files.
- **`GLOSSARY.md`** (under Language, after **Draft data**; no implementation details):
  - "**App files**: The files and databases a **Mini App** keeps for itself as part of its data, private to it. A **Draft** works on a copy of them in its **Draft data**. _Avoid_: sandbox, storage folder"
  - "**App database**: A database among a **Mini App**'s **App files**, which the Mini App (and the **Agent**, when asked) reads and changes with SQL. _Avoid_: store, table file"
- **`docs/agents/storage/HANDOFF.md`** (new):
  - a short intro (issue #60, the plan → implement → verify flow as in `docs/agents/harness/HANDOFF.md`);
  - a "Done" table row for #60 (what was built, the checks run with timings, deviations, the verifier's fixes; the verify agent fills in the commit hash);
  - "How to check" (the commands of §11);
  - "Known gaps and risks" (§12).
  - The verify agent copies this plan to `docs/agents/storage/plan-60.md`.
- `scripts/verify-android.sh`: add `e2e-app-storage` to the `--all` list.

## 10. Tests

### 10.1 TypeScript

- **`packages/bridge/test/storage.test.ts`** (new; a fake host via `createFakeHost`, validating both ways against the schemas):
  - each `files` method sends the exact request (base64 for bytes, `append`/`recursive` booleans present, `""` default for `list`);
  - `readBytes` decodes; `exists` maps `stat` null/non-null; `delete` returns the boolean;
  - a `{ok:false,error}` reply becomes a `StorageError` with code, message and path, and `instanceof` the module's `StorageError`;
  - a rejected call becomes `StorageError("io")`;
  - type checks: a non-string path, non-bytes, a negative offset, NaN/Infinity/Date/object params, non-array params → `TypeError`/`RangeError` with no call made;
  - over 8 MiB bytes → `too_large` with no call;
  - bigints are encoded `{$bigint}`; booleans → 1/0; `ArrayBuffer`/`Uint8Array` → `{$blob}`;
  - decoding `$blob`/`$bigint`/`$real` cells and `lastInsertRowid`;
  - `run` uses `rows:"none"`, `get` uses `rows:"first"` and returns `undefined` for no rows, `query` builds objects (a `__proto__` column is an own property);
  - `batch` accepts strings and objects;
  - `close()` then any call → `closed` with no host call;
  - the module objects are frozen;
  - `bridgePrelude()` contains `startStorage` before the freeze.
- **`packages/contracts/schemas/host-calls.examples.json`:** valid and invalid examples for each of the 17 new messages (request and reply). Invalid ones include:
  - a `storageError` with an unknown code;
  - a `sqlParam` `{$bigint:"1.5"}`;
  - `rows:"some"`;
  - a batch with 0 statements;
  - a reply missing `ok`.
  The existing test enforces that every message has examples and that miniapp calls are `morph0.*`.
- **`packages/agent-tools/test/tools.test.ts`** (or the file covering `write_data`), with `FakeAppData`:
  - each op's result text and details;
  - missing `path`/`content` errors;
  - write/delete/sql take the edit lock (a second Conversation's lock → the "being edited" error) and list/read don't;
  - `busy`/`not_found` messages pass through;
  - long reads get the continuation note;
  - SQL rows are cut at 100 / 16 KiB with the note; `$bytes` cells show; "OK: N rows changed";
  - with no `appData`, the "aren't available" message;
  - after the stopping rule, write ops are refused like `write_data`.
- **`packages/agent-tools/test/cards.test.ts`:** running and done cards for both tools; no Mini App card.
- **`packages/agent-tools/test/instructions.test.ts`:** the new Data-line substrings, tool listing, prompt budget.
- **Contract suite `packages/contracts/src/contract/agent-tools.ts`:** whatever it enumerates (it compares parameters with `AGENT_TOOLS`), plus a smoke of `app_files list` with the fake.
- **`host/app-data.test.ts`** (new): `createAppData(createFakeHost({...}).call)` sends each call's exact request, returns values, and throws `error.message` on `{ok:false}`.
- **`packages/app-store/test/app-store.test.ts`:** §7 (`files/` subtree through startDraft, Keep, Discard, reset).
- `pnpm -r typecheck` covers `packages/contracts/bridge/App.tsx` (`nsh check bridge`) and the vendored-docs staleness check.

### 10.2 Kotlin JVM (`cd android && ./gradlew …`)

- **`AppFilePathsTest`:** a table of accepted paths (`a`, `a/b.txt`, `photos/`, Unicode, 255-byte name) and refused ones (`/a`, `../a`, `a/../b`, `./a`, `a//b`, `.hidden`, `a\\b`, `a\u0000b`, `a\nb`, 256-byte name, 1025-byte path, 33 levels, `x.db-journal` as a write target), each with its message. `dbPath("budget") == "budget.db"`, `dbPath("x.db") == "x.db"`.
- **`AppFileAreaTest`** (temp dir, `JvmFileAccess`, small injected limits):
  - text and bytes round trip; append; replace is atomic (no temp left);
  - parents created;
  - `list` (root, nested, recursive, sorted, hidden and links skipped); `stat` null; `mkdir` idempotent, `exists` when a file is there;
  - `move` (replace file, refuse dir, into itself, missing source);
  - `delete` (file, empty dir, `not_empty`, recursive, missing → false, root refused);
  - **symlink** planted (`Files.createSymbolicLink` to a file outside, and a directory link) → read/write/append/list-into refused `invalid_path`, and the outside file unchanged;
  - **hard link** (`Files.createLink`) → refused;
  - **quota**: a write past the quota is refused and nothing is written; usage exact after write/append/replace/delete/move;
  - entry cap; 8 MiB per-call cap (read with no length on a bigger file → `too_large`; with offset/length works);
  - `dataDir` deleted → `closed` and nothing recreated;
  - leftover `.x.123.tmp` removed by `cleanTemps` and not counted after.
- **`SqlScriptTest`:**
  - split: semicolons in `'…'`, `"…"`, `` `…` ``, `[…]`, `--` and `/* */` comments; trailing/empty statements; `CREATE TRIGGER … BEGIN …; …; END;` stays one statement; `CREATE TEMP TRIGGER`.
  - check: `ATTACH`, `/* c */ attach`, `-- c\nDETACH`, `BEGIN`, `begin transaction`, `COMMIT`, `END`, `SAVEPOINT x`, `RELEASE x`, `ROLLBACK`, `VACUUM INTO '/x'`, `VACUUM main INTO 'x'` all refused; `VACUUM` allowed.
  - PRAGMA: `user_version = 3`, `main.user_version`, `table_info(t)` and `foreign_keys=ON` allowed; `journal_mode=WAL`, `max_page_count=1`, `temp.user_version`, `page_size=1024` and `writable_schema=1` refused.
- **`ViewStorageTest`** (`JdbcSqlEngine`, a direct executor, every reply validated with `dev.morph0.contracts.HostCallSchemas` as in `StorageCallsTest`):
  - all 12 calls happy path;
  - `exec` of a 3-statement script; a failing script leaves nothing (atomic);
  - `query` modes; `batch` atomic (second statement fails → first rolled back, error `sqlite` with SQLite's message);
  - value round trip: 2^53+1 → `$bigint`, 1.5, `$blob`, null, text, boolean → 1, whole double → INTEGER (`typeof()` = integer);
  - over `MAX_SQL_ROWS` (injected small) → `too_large`; `run`/`query` with two statements → `unsupported`; `ATTACH` → `unsupported`;
  - quota through `max_page_count` (small injected quota, insert a big blob → `quota`, row count unchanged);
  - usage includes the db;
  - `files.delete("notes.db")` while open → the connection closes, the next `query` on `notes` sees a new empty database (no such table);
  - `files.move` of a directory holding an open db closes it;
  - 17th open → `quota`;
  - `close()` → later calls `closed`, the connections are closed, the io barrier ran;
  - two `ViewStorage`s on one dir share an area (one connection; release by one keeps it open for the other; the last release closes);
  - Draft isolation (§7);
  - no `*-journal`/`-wal`/`-shm` files after any call.
- **`AppFileCallsTest`:**
  - refusals (bad app id rejects; no app.json; draft without Draft; write/delete/sql while `usesStorage` → `busy`; list/read while running allowed);
  - stable seed for a Draft-only app creates `data/files`;
  - utf8 read cap cut at a character boundary; invalid UTF-8 → message; base64 cap;
  - list truncation at 500;
  - SQL: script in one transaction, `params` with one statement, result cap 100 rows + `truncated`, `$bytes` cells, a missing db without CREATE → `not_found` and no file made;
  - every reply schema-checked.
- **`HostFileStoreTest`:** the lock tests of §7.
- **`MiniAppCallsTest`:** a router built with a `ViewStorage` answers `morph0.files.stat`; without one it doesn't register it.
- **`MiniAppGrantsTest`:** the updated storage list.
- **`ExecutionWorkspaceTest`:** the existing tests still pass with the lock parameter defaulted.

### 10.3 Kotlin on the device: `android/app/src/androidTest/java/dev/morph0/shell/AndroidStorageTest.kt`

JUnit 3 `InstrumentationTestCase`, platform runner, no AndroidX. Uses `instrumentation.targetContext.cacheDir`. Cases:
1. A database opened by `AndroidSqlEngine`: `PRAGMA journal_mode` = `delete`; no `android_metadata` table; after inserts there is no `-journal`, `-wal` or `-shm` file.
2. Typed binds round trip through `statement()` (Long 2^53+1, Double, Blob, null, Text); `typeof()` per column.
3. `INSERT … RETURNING id` returns a row and `changes == 1` (skip if `sqlite_version()` < 3.35).
4. `changes` is the `total_changes` difference (UPDATE of 3 rows → 3, then SELECT → 0).
5. `setMaxBytes` small → inserting a big blob throws `StorageError("quota")` and the count is unchanged.
6. A 3 MB blob row read → `StorageError("too_large")`.
7. A junk file `bad.db` → `StorageError("sqlite")`, and the file **still exists** with its bytes.
8. `SqlCancel.cancel()` from another thread during a long recursive-CTE query → `closed`.
9. `AppFileArea` with `AndroidFileAccess`: a planted `Os.symlink` → read refused; a hard link (`Os.link`, skip if EPERM, as on the emulator's SELinux) → refused; `NOFOLLOW_LINKS` opens work on device.

Run: `cd android && ANDROID_SERIAL=emulator-5560 ./gradlew :app:connectedDebugAndroidTest`. This installs and **uninstalls** the app on that emulator only. Never with the phone selected.

### 10.4 e2e: `scripts/e2e-app-storage.sh` (new, modelled on `scripts/e2e-python.sh` and `scripts/e2e-demo.sh`)

Header comment as in the others. Accepts `--no-build`. Requires `ANDROID_SERIAL`, and **refuses anything but `emulator-*`** (`case "$ANDROID_SERIAL" in emulator-*) ;; *) die "e2e-app-storage clears app data (pm clear): emulators only" ;; esac`). Builds the compiler and the APK as `e2e-python.sh` does, `install -r`, `pm clear`, writes `files/store/test/codex-script.json`, launches. Helper functions are copied from `e2e-python.sh` (`as_app`, `screen`, `wait_for`, `tap_id`, `say`, `said`, `results`-style greps for `app_files`/`app_sql`). `APP=storage-check`. The Mini App `App.tsx` (one `write_file` step) does, on start:

```tsx
import { mount, signal, Text, View } from "nsh";
import { files, sqlite, StorageError } from "morph0";

const status = signal("storage: running");
const code = (p: Promise<unknown>) => p.then(() => "allowed", (e) => (e instanceof StorageError ? e.code : "other"));

async function check(): Promise<string> {
  const runs = ((await files.exists("runs.txt")) ? Number(await files.readText("runs.txt")) : 0) + 1;
  await files.writeText("runs.txt", String(runs));
  await files.writeText("logs/run.log", `run ${runs}\n`, { append: true });
  await files.writeBytes("blob.bin", new Uint8Array([0, 1, 2, 255]));
  const bytes = await files.readBytes("blob.bin");
  const seed = (await files.exists("seed.txt")) ? await files.readText("seed.txt") : "none";
  const db = await sqlite.open("notes");
  await db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, big INTEGER, data BLOB); CREATE INDEX IF NOT EXISTS notes_body ON notes (body)");
  await db.run("INSERT INTO notes (body, big, data) VALUES (?, ?, ?)", [`run ${runs}`, BigInt("9007199254740993"), new Uint8Array([7, 8])]);
  const atomic = await code(db.batch(["INSERT INTO notes (body) VALUES ('ghost')", "INSERT INTO notes (body) VALUES (NULL)"]));
  const ghost = await db.get<{ n: number }>("SELECT count(*) AS n FROM notes WHERE body = 'ghost'");
  const rows = await db.query("SELECT id, body, big, data FROM notes ORDER BY id");
  const last = rows[rows.length - 1];
  const escapes = await Promise.all([
    code(files.readText("../storage.json")),
    code(files.writeText("/data/local/tmp/x", "x")),
    code(sqlite.open("../../other-app/data/files/x")),
    code(db.exec("ATTACH DATABASE 'x.db' AS x")),
    code(files.writeBytes("big.bin", new Uint8Array(9 * 1024 * 1024))),
  ]);
  const ok = bytes.join(",") === "0,1,2,255" && last.big === BigInt("9007199254740993") && (last.data as Uint8Array).join(",") === "7,8" && atomic === "sqlite" && ghost?.n === 0;
  return `storage ${ok ? "ok" : "BAD"} runs=${runs} rows=${rows.length} seed=${seed} escapes=${escapes.join(",")}`;
}

check().then(
  (s) => { status.set(s); console.log(s); },
  (e) => { const s = `storage failed: ${e?.code ?? ""} ${e?.message ?? e}`; status.set(s); console.error(s); },
);

mount(() => (
  <View style={{ flex: 1, padding: 24, paddingTop: "env(safe-area-inset-top)", backgroundColor: "#ffffff" }}>
    <Text style={{ fontSize: 16, color: "#0f172a" }}>{status()}</Text>
  </View>
));
```

The expected escapes are `invalid_path,invalid_path,invalid_path,unsupported,too_large`. Written as `E` below.

**Script steps** (one Codex reply per step, used up in order). Turn 1 is "Build a storage check":
- `create_app` `{name:"Storage Check", description:"Checks files and SQLite.", icon:{emoji:"🗄️", color:"#0ea5e9"}, capabilities:["storage"]}`
- `write_file` App.tsx
- `run_draft`
- text "Storage check built."

**Checks:**
1. **Draft run on Draft data.**
   - `apps/storage-check/logs/draft.log` contains `storage ok runs=1 rows=1 seed=none escapes=E`.
   - `draft-data/files/` has `runs.txt` (= `1`), `logs/run.log`, `blob.bin` (4 bytes) and `notes.db`.
   - `data/files` doesn't exist or lacks `runs.txt`.
   - `find files/store/apps/storage-check -name '*-journal' -o -name '*-wal' -o -name '*-shm'` is empty.
2. **Agent tools.** Turn 2 is "Check the data". Steps:
   - `app_files {app, version:"draft", op:"list"}`
   - `app_files {…, op:"read", path:"runs.txt"}`
   - `app_sql {app, version:"draft", db:"notes", sql:"SELECT count(*) AS n FROM notes"}`
   - `app_files {app, version:"stable", op:"write", path:"seed.txt", content:"hello"}`
   - `app_sql {app, version:"stable", db:"notes", sql:"CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, big INTEGER, data BLOB); INSERT INTO notes (body) VALUES ('seeded')"}`
   - `app_files {app, version:"draft", op:"delete", path:"blob.bin"}`
   - text "Data checked."

   Assert in the Conversation log:
   - the list result names `notes.db` and `runs.txt`;
   - the read result is `1`;
   - the SQL result has `"n": 1`.

   On disk:
   - `data/files/seed.txt` = `hello`;
   - `data/files/notes.db` exists;
   - `draft-data/files/blob.bin` is gone;
   - `data/files/runs.txt` is absent (**Draft writes didn't reach Stable**).
3. **Keep.**
   - `tap_id keep-$APP`, then wait for `Kept`.
   - `draft-data` is gone.
   - `data/files` still has `seed.txt` and `notes.db`, and no `runs.txt`.
4. **Stable on the real data, then restart.**
   - Back to the launcher, `tap_id app-$APP`; wait for `storage ok runs=1 rows=2 seed=hello escapes=E` on screen (the seeded row plus run 1).
   - `am force-stop`, relaunch, open again; wait for `storage ok runs=2 rows=3 …` (**data survived the restart**).
   - `data/files/runs.txt` = `2`.
5. **No journals** anywhere under the app (repeat the `find`).
6. **Draft copy and Discard.** Turn 3 is "Tweak it". Steps:
   - `edit_file` App.tsx (change the background colour), which creates a Draft whose Draft data is a copy;
   - `run_draft`;
   - `app_sql {version:"stable", db:"notes", sql:"SELECT count(*) AS n FROM notes"}`;
   - `app_sql {version:"draft", …same}`;
   - `discard_draft {app}`;
   - text "Tweak discarded."

   The script taps the AlertDialog's `Discard` (`wait_for 'text="Discard"'`, tap its centre). Assert:
   - after the run, `draft-data/files/runs.txt` = `3` while `data/files/runs.txt` = `2`;
   - the SQL results are `"n": 3` (stable) and `"n": 4` (draft);
   - after the discard, `draft-data` is gone and `data/files/runs.txt` is still `2`.
7. No `FATAL EXCEPTION`, no `ANR in dev.morph0`.

Print the turn times. The script removes `codex-script.json` on exit (trap). The refusal "Agent write while the version runs" is left to `AppFileCallsTest`: on a device a turn can't run while a Mini App covers the chat.

## 11. Checks to run (all must pass)

1. `pnpm -r typecheck`
2. `pnpm -r test`
3. `scripts/build-compiler.sh --test` (runs `cargo test --release --locked` in `native/compiler`, rebuilds the `.so`)
4. `cd android && ./gradlew :app:testDebugUnitTest :runtime:testDebugUnitTest :bridge:testDebugUnitTest :contracts:test :app:assembleDebug`. Module names verified: `app`, `bridge`, `runtime`, `contracts` (Kotlin JVM, hence `:contracts:test`), `tokenstore`.
5. `cd android && ANDROID_SERIAL=emulator-5560 ./gradlew :app:connectedDebugAndroidTest` (emulator only)
6. `ANDROID_SERIAL=emulator-5560 scripts/e2e-app-storage.sh`
7. Regression on the same emulator: `ANDROID_SERIAL=emulator-5560 scripts/e2e.sh --no-build` (localStorage across force-stop). If time allows, `scripts/e2e-demo.sh --no-build` (Draft data copy and Keep). If the emulator was started without `-gpu host`, uiautomator timings may fail; see HANDOFF.

## 12. Implementation steps (in order; run the narrow tests after each)

1. **Contracts.**
   - `packages/contracts/src/app-data.ts` (constants, codes, `AppData` types); export it.
   - `host-calls.json`: the `$defs` and 17 messages; `host-calls.examples.json` examples.
   - `tools.ts`: the `app_files`/`app_sql` params, schemas and names.
   - `bridge/morph0.d.ts` and `bridge/App.tsx`.
   - `fakes/app-data.ts` and `fakes/index.ts`; `test/fakes.test.ts`.
   - `pnpm --filter @morph0/contracts test`.
2. **Bridge JS.** `packages/bridge/src/storage.ts`, `prelude.ts`, `index.ts`, `test/storage.test.ts`. `pnpm --filter @morph0/bridge test`.
3. **Linker.** `link.rs` `MORPH0_EXPORTS`, `link_tests.rs`. `scripts/build-compiler.sh --test`.
4. **Kotlin core.**
   - `AppFilePaths.kt`, `SqlScript.kt`, `SqlEngine.kt`, `AppFileArea.kt`, `StorageWire.kt`, `AppStorage.kt`;
   - the `libs.versions.toml` and `app/build.gradle.kts` sqlite-jdbc test dependency;
   - `JdbcSqlEngine.kt` (test) and the §10.2 tests for these.
   - `./gradlew :app:testDebugUnitTest --tests 'dev.morph0.shell.AppFile*' --tests 'dev.morph0.shell.SqlScript*' --tests 'dev.morph0.shell.ViewStorage*'`.
5. **Android engine.** `AndroidSqlEngine.kt`; the androidTest setup in `app/build.gradle.kts`; `AndroidStorageTest.kt`. `:app:connectedDebugAndroidTest` on emulator-5560.
6. **Wiring.**
   - `MiniAppCalls.kt`, `NshMiniAppScreen.kt` (view storage, destroy order);
   - `HostFileStore.kt` lock; `ExecutionWorkspace.kt` lock;
   - `MainActivity.kt` (executor, `AppStorage`, shutdown);
   - `runtime/MiniAppGrants.kt`;
   - tests `MiniAppCallsTest`, `MiniAppGrantsTest`, `HostFileStoreTest`.
7. **Agent calls (Kotlin).** `AppFileCalls.kt`, registered in `MainActivity`; `AppFileCallsTest`. `host/nsh.json` gets `"appData.*"`.
8. **Agent tools (TS).**
   - `packages/agent-tools/src/tools.ts` (deps `appData`, two tools, `LABELS`), `cards.ts`, tests;
   - `host/app-data.ts` + test, `host/services.ts`, `host/agent.ts`.
9. **App store test** (§7).
10. **Docs.**
    - `instructions.ts` + test; re-vendor docs;
    - `docs/adr/0006-mini-app-files-and-sqlite.md`; `GLOSSARY.md`; `docs/agents/storage/HANDOFF.md`;
    - `scripts/verify-android.sh` `--all` list.
11. **e2e.** `scripts/e2e-app-storage.sh` (`chmod +x`), run on emulator-5560.
12. **All checks of §11.** Record timings and deviations in the handoff. Don't commit (the verify agent commits).

## 13. Risks

- **`rawQueryWithFactory` DML execution.** Running INSERT/UPDATE/DDL through a cursor relies on `moveToFirst()` stepping the statement. It is well established (androidx does the equivalent for queries), but `AndroidStorageTest` case 2–4 must prove it on API 36. If some statement type misbehaves (for example a PRAGMA that sets a value), fall back to `compileStatement` + typed binds + `executeUpdateDelete()` for statements whose `columnCount` is 0. Record the fallback.
- **Splitter vs SQLite disagreements** on exotic syntax (a `CASE … END;` inside a trigger body ends the trigger early, as `sqlite3_complete` would). Security isn't at stake, since Android runs only the first statement of each piece and the check reads that piece's first keyword. Odd scripts may fail with a syntax error; documented.
- **Statement filtering instead of an authorizer.** An allowlist of PRAGMAs and a denylist of commands. A future SQLite feature that writes files from a plain statement would get through; reviewed against SQLite 3.4x. The ADR records the residual risk.
- **NOFOLLOW on Android's `java.nio`.** Assumed to map to `O_NOFOLLOW` (API 26+). `AndroidStorageTest` case 9 checks it; if not, open with `Os.open(O_NOFOLLOW)` and wrap the descriptor, as `AndroidFileAccess.open` does.
- **The cached usage drifts** if something outside the storage thread writes into an acquired folder. Today nothing does (§4.3). A future Host feature that writes into `data/` must go through `AppStorage` or invalidate the area.
- **Transient journal space** (up to the database's size during a write) isn't counted in the quota.
- **The close barrier stalls `io`** up to 10 s if SQLite ignores a cancel. In practice the cancel interrupts at the next VM step.
- **Larger prelude.** The Bridge prelude grows by a few KB in every Mini App bundle.
- **Instrumented tests uninstall the app.** `connectedDebugAndroidTest` and the e2e `pm clear` wipe app data: emulator only (`ANDROID_SERIAL=emulator-5560`; `emulator-5554` is also attached), never `ZN4227H5VV`.
- **sqlite-jdbc vs Android SQLite differences** (version, compile options): the JVM tests prove our logic, not the platform's. The device test and the e2e are the platform proof.
- **A run_draft hidden view still running during Keep/Discard** (pre-existing): its calls then fail `closed`; nothing is recreated or corrupted.

## Deviations (implement agent)

The plan was followed step by step. Where it didn't fit, the smallest sound fix was taken:

1. **`ViewStorage.handle(name, data, reply: HostReply)`** takes the whole reply, not `reply::resolve`. The call runs off the UI thread, so a malformed request must be rejected from there; the router's own catch only covers the UI thread.
2. **Owners.** The 12 `morph0.files.*`/`morph0.sqlite.*` messages are `owner: "bridge"` (the plan didn't say), so `MiniAppCallsTest`'s "a view answers only the Bridge's calls" still holds. `appData.*` is `android-shell` as planned.
3. **Extra `$defs`:** `sqlRowid` (number | `$bigint`) and `agentSqlCell` (adds `$bytes`, no `$blob`), shared by the replies.
4. **`close()` twice resolves** without a call, instead of throwing `closed` (morph0.d.ts says "its *other* calls then throw"). **`batch([])` resolves `[]`** without a call, since the schema needs at least one statement.
5. **`ResultLimits.truncate` and `StatementResult.truncated`** were added for the Agent's 100-row cut. The Mini App calls still fail `too_large` and never truncate.
6. **Names.** The plan's `Area` is `AppDataArea` (public, because `withArea`'s lambda exposes it). `SqlCancel` has `onCancel(stop)` instead of an internal var, since the engines live in two source sets. `AppStorage.executor` is an `Executor`.
7. **`AppFileArea.dbFile(create = true)` creates the empty file itself** (with `Files.createFile`, which never follows a link), so the entry count is exact and SQLite opens a 0-byte file as a new database. The JS `StorageError.path` for `move` is `from`.
8. **Links can't be deleted by name.** `lookup` refuses any link on the path, the last component included, with `invalid_path`. A recursive delete of a parent unlinks links without following them. Mini Apps and the Agent can't create links, so only a planted one is affected.
9. **PRAGMA filter:** `table_list` may take a parenthesised argument (SQLite supports `table_list(t)`). The argument PRAGMAs refuse the `= value` form.
10. **Agent read of non-UTF-8 text** fails with code `unsupported` ("…isn't UTF-8 text (from byte N): read it with encoding base64").
11. **Quota messages from SQLite** (`SQLITE_FULL`) are reworded by the area with the real quota ("…would pass 100 MiB."). The engine itself says "The database is full.".
12. **`host/app-data.ts` calls with `{ timeout: 0 }`.** The calls queue behind the Mini Apps' own on the storage thread, and every operation is bounded.
13. **New `HostFileStoreTest.kt`.** There was no such test file before.
14. **e2e flow details.** Keep is tapped on the chat's Mini App card (scrolling up to it). Opening the Draft from the launcher would have run it once more. Turn 3 starts from **Edit with chat** on the running Stable, which closes the Stable view, so `app_sql version:"stable"` isn't refused as busy. After the force-stop the scripted Codex script is rewritten to hold only turn 3, because the scripted backend starts at its first reply in a new process. The AlertDialog's button is matched as `Discard|DISCARD`.
15. **Regression e2e.** `scripts/e2e.sh --no-build` (on a release APK) and `scripts/e2e-demo.sh --no-build` both fail before any storage step, for reasons #60 didn't cause. `e2e.sh` looks for "Install demo Mini App" on home, and `e2e-demo.sh` waits for a `composer` testID. Both went away in the tabbed home redesign (`d81d049`). Neither was fixed (out of scope); recorded in `docs/agents/storage/HANDOFF.md`.
16. **`FakeAppData`** has no `mkdir`, and its directories are implied by files only.

## Verify

All 16 deviations accepted. The verifier's fixes (EXPLAIN through the SQL filter, a fresh database's page cap at a full quota, a 30 s limit on the Agent's SQL) are in `HANDOFF.md`.
