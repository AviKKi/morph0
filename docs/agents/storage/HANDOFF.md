# Handoff: Mini App file storage and SQLite (#60)

This handoff records issue #60: each Mini App gets its own files (`files` in the `morph0` module) and SQLite databases (`sqlite`), private to it, inside its data folder, and the Agent gets `app_files` and `app_sql` to inspect and change them. Read `AGENTS.md`, `GLOSSARY.md` (**App files**, **App database**) and `docs/adr/0006-mini-app-files-and-sqlite.md` first.

The work ran as in `docs/agents/harness/HANDOFF.md`: a plan agent wrote `.cache/plans/plan-60.md` (copied here as `plan-60.md`), an implement agent wrote the code, the tests and this file without committing, and a verify agent reviews, re-runs the checks and commits.

## Done

| Task | Commit | What |
|---|---|---|
| #60 files and SQLite | `381b272` | **Contracts:** `src/app-data.ts` (limits, the 13 `StorageErrorCode`s, the `AppData` seam), 12 `morph0.files.*`/`morph0.sqlite.*` and 5 `appData.*` messages in `host-calls.json` with examples, `app_files`/`app_sql` in `tools.ts`, `FakeAppData`, `morph0.d.ts` and the type-checked `bridge/App.tsx`. **Bridge JS:** `packages/bridge/src/storage.ts` (`startStorage`, in the prelude before the module is frozen, `host.call` with no timeout, base64 bytes, tagged `$blob`/`$bigint`/`$real` values, `StorageError`). **Linker:** `MORPH0_EXPORTS` gains `StorageError`, `files`, `sqlite`. **Kotlin:** `AppFilePaths` (logical paths), `AppFileArea` (lstat walk, NOFOLLOW open-then-check, atomic replace, hard links refused, cached usage and entry count, 100 MiB / 10,000 entries / 8 MiB per call), `SqlScript` (statement splitter and filter), `SqlEngine` + `AndroidSqlEngine` (platform SQLite, DELETE journal, typed binds through `rawQueryWithFactory`, no-op corruption handler), `StorageWire`, `AppStorage` (`morph0-storage` thread, shared areas per data folder, `ViewStorage` per view, close barrier on `io`), `AppFileCalls` (`appData.*`), the app-data lock in `HostFileStore` and `ExecutionWorkspace`, the 12 calls in `MiniAppGrants`' always-granted storage list. **Agent:** `app_files`/`app_sql` tools and cards, `host/app-data.ts`, instructions, re-vendored docs. **Docs:** ADR 0006, glossary. **Checks:** listed below; all pass. |

## How to check

1. `pnpm -r typecheck`
2. `pnpm -r test`
3. `scripts/build-compiler.sh --test` (cargo tests in release, then the `.so`), or `cd native/compiler && cargo test --locked`
4. `cd android && ./gradlew :app:testDebugUnitTest :runtime:testDebugUnitTest :bridge:testDebugUnitTest :contracts:test :app:assembleDebug`
5. `cd android && ANDROID_SERIAL=emulator-5560 ./gradlew :app:connectedDebugAndroidTest` (`AndroidStorageTest`, 9 cases; installs and **uninstalls** the app: emulators only)
6. `ANDROID_SERIAL=emulator-5560 scripts/e2e-app-storage.sh [--no-build]` (refuses any serial but `emulator-*`; also in `scripts/verify-android.sh --all`)

Implement run (2026-12-16, emulator-5560, AVD `morph0_fresh`, API 36 arm64, `-gpu host`):

- `pnpm -r typecheck`: pass (11 projects).
- `pnpm -r test`: pass. contracts 235, bridge 75, agent-tools 128, app-store 25, host 162, builder 20, auth 37, host-files 12, conversations 23, runtime 39, turn-runner 70 (2 skipped).
- `scripts/build-compiler.sh --test`: pass, 28 cargo tests, 66 s with the rebuild. `cargo test --locked` (debug): 28 pass.
- Gradle (`--no-build-cache`): app 242 (1 skipped), runtime 42, bridge 96, contracts 5, all pass; `:app:assembleDebug` builds.
- `:app:connectedDebugAndroidTest`: 9/9 pass in 0.88 s. The cancel case shows `CancellationSignal` stops a running recursive CTE.
- `scripts/e2e-app-storage.sh --no-build`: pass in 71 s. Turns took 10.6 s (build and run_draft), 5.3 s (six Agent data calls) and 12.7 s (edit, run_draft, two SQL calls, discard).

Verify run (2026-12-16, same emulator, after the verifier's fixes below):

- `pnpm -r typecheck`: pass. `pnpm -r test`: pass (same counts as above).
- `cd native/compiler && cargo test --locked`: 28 pass. `scripts/build-compiler.sh --test`: pass.
- Gradle: app 245 (1 skipped), runtime 42, bridge 96, contracts 5, all pass; `:app:assembleDebug` builds.
- `ANDROID_SERIAL=emulator-5560 ./gradlew :app:connectedDebugAndroidTest`: 9/9 pass.
- `ANDROID_SERIAL=emulator-5560 scripts/e2e-app-storage.sh --no-build`: pass (turns 10.5 s, 5.3 s, 12.7 s).
- Harness regressions on emulator-5560: `scripts/e2e-python.sh --no-build` and `scripts/e2e-artifacts.sh --no-build` pass.

## Verifier's fixes

- **EXPLAIN got past the SQL filter.** `EXPLAIN PRAGMA writable_schema=1` (or `temp_store_directory`, and other PRAGMAs SQLite applies while compiling) passed `SqlScript.check`, which saw only `EXPLAIN`, yet SQLite sets the flag at compile time (checked with the sqlite3 CLI). `check` now strips `EXPLAIN [QUERY PLAN]` and checks the statement it explains. Test: `SqlScriptTest`.
- **A new database could grow past the quota.** When the files already filled the quota (or a page of rounding took usage just past it), the remaining room was 0, so `setMaxBytes(0)` ran `PRAGMA max_page_count = 0`, which SQLite treats as "leave the cap alone": unlimited on a fresh connection. The cap is now at least 1 byte (one page). Test: `ViewStorageTest` "a new database can't grow when the files already fill the quota" (it fails without the fix).
- **A runaway Agent query held storage for good.** `app_sql` ran with a `SqlCancel` nothing ever cancelled and no `host.call` timeout, so a recursive CTE without an end would block the storage thread, and with it every Host copy, move or remove of `apps/` on `io`, until the app restarted. It's now stopped after 30 s (`AGENT_SQL_TIMEOUT_MS`), rolled back, with a message telling the Agent why. Test: `AppFileCallsTest` "a runaway query is stopped after the time limit and keeps nothing".
- `morph0.d.ts`: the `exists` code's description now matches what throws it (`mkdir` onto a file, a `move` onto a directory); a file where a directory must be is `not_a_directory`. Docs re-vendored.
- `scripts/e2e-app-storage.sh`: the Mini App now also lists and deletes a scratch folder, so the first acceptance criterion (write, read, list, delete) runs on the device too, not only in `ViewStorageTest`. It passed again on emulator-5560 (turns 8.7 s, 5.2 s, 12.7 s).

## Deviations from the plan

See the "Deviations" section at the end of `plan-60.md`. The verifier accepted all 16: each keeps the plan's guarantees, and the d.ts documents the visible ones (a second `close()` resolving, `batch([])` resolving `[]`).

## Known gaps and risks

- **`rawQueryWithFactory` for DML.** INSERT/UPDATE/DDL/PRAGMA/VACUUM run through a cursor stepped once. `AndroidStorageTest` proves it on API 36 only; older APIs (26–35) aren't tested on a device.
- **The splitter can disagree with SQLite** on exotic syntax (a `CASE … END;` inside a trigger body ends the trigger early, as `sqlite3_complete` would). Security isn't at stake: Android runs only the first statement of each piece, and the filter reads that piece's first keyword.
- **Statement filtering instead of an authorizer.** A future SQLite statement that writes files would pass the filter.
- **The cached usage drifts** if something outside the storage thread writes into a data folder while a view holds its area. Nothing does today. A future Host feature that writes into `data/` must go through `AppStorage`.
- **Journal space** during a write (up to the database's size) isn't counted in the quota.
- **The close barrier** can hold `io` for up to 10 s if SQLite ignored a cancel.
- **A link planted in an app's files** can't be deleted by name (any path through a link is `invalid_path`). A recursive delete of its parent unlinks it. Mini Apps and the Agent have no way to create links.
- **Larger prelude:** `startStorage` adds about 9 KB of source to every Mini App bundle.
- **Fake builder** (`packages/contracts/src/fakes/builder.ts`): unchanged; it accepts any `morph0` import.
- **A Mini App's runaway query** (no time limit) holds the storage thread and the app-data lock until its view closes, which cancels it. Meanwhile other Mini Apps' storage calls and the Agent's app data calls wait, and so does any Host copy, move or remove of `apps/` on `io` (a background turn's `startDraft`, for example). The Agent's own SQL stops after 30 s.
- **Stale e2e scripts (not caused by #60):** `scripts/e2e.sh` expects "Install demo Mini App" on home, and `scripts/e2e-demo.sh` expects a `composer` testID after sign-in. The tabbed home redesign (`d81d049`) moved the first to the Discover page and removed the second. `e2e-agent`, `e2e-controls`, `e2e-edit`, `e2e-turns` and `e2e-sms` are stale the same way. Filed as #61. They weren't used as regression checks here; `e2e-python` and `e2e-artifacts` were. localStorage stays covered by `MiniAppCallsTest`, `StorageCallsTest` and the bridge's `local-storage.test.ts`.
- Nothing has run on a real phone.
