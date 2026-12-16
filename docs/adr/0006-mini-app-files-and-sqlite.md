# Mini Apps keep files and SQLite databases in a Bridge-owned area of their data, on one storage thread

Each Mini App gets its own file area at `data/files/` (and `draft-data/files/` for a Draft), reached through the `morph0` module's `files` and `sqlite` with logical relative paths, a 100 MiB quota for files and databases together, and no way to name another app's folder. Databases are ordinary files in that area, opened with Android's platform SQLite in the DELETE rollback journal, so between calls a database is exactly its `.db` file and every Draft copy, Keep, Discard and delete keeps working as plain file operations. All of it runs on one `morph0-storage` thread, each operation holding the app-data lock that the Host's copies, moves and removes of `apps/` also take; a view's connections close when the view closes, behind a barrier on the `io` thread, and the Agent reaches the same area through `app_files` and `app_sql`, refused while the app is using that folder.

## Considered Options

- **NSH's own `fs` grant on `${dataDir}`**: no confinement to `files/`, no quota, and invisible to the Agent's tools and to the Host's ordering of Draft copies.
- **WAL journal**: committed data sits in `-wal` while a connection is open, so every copy would need a checkpoint and a close first.
- **A bundled SQLite (requery) or sql.js/wasm**: APK size and memory, for features Mini Apps don't need.
- **Robolectric for the JVM tests**: heavy, not cached, and it doesn't prove platform behaviour. Instead the engine sits behind an interface: sqlite-jdbc in JVM tests, plus an instrumented test of Android's SQLite.
- **Running storage on `io`**: the simplest ordering, but a long query would stall the Host's saves.

## Consequences

- Journal space during a write (up to the database's size) isn't counted in the quota.
- Android has no SQLite authorizer, so user SQL is filtered by its first keyword: no ATTACH/DETACH, no transaction statements (`batch` and multi-statement `exec` are the transactions), no VACUUM INTO, and only an allowlist of PRAGMAs; `EXPLAIN` is checked as the statement it explains, since SQLite applies some PRAGMAs while compiling. A future SQLite statement that writes files would get through the filter; it was reviewed against SQLite 3.4x.
- Parameters are positional only (Android binds by index), and a row must fit Android's ~2 MB cursor window.
- Python (`execute_python`) can't see app files; data access stays behind the two audited tools.
- A Mini App's statement has no time limit: it runs until it ends or its view closes, holding the storage thread and the app-data lock, so a Host copy of `apps/` on `io` waits for it. The Agent's `app_sql` is stopped after 30 s.
