# Plan B: `run_command`, the Toybox command broker

Spec: Morph0_Harness_Expansion_Spec.md §5 (all), §3 (scopes), §7 (instructions), §8.1 (test layers).
Builds on A2 (uncommitted, being verified): `ExecutionWorkspace.kt`, `ExecutionCalls.kt`, `host/execution.ts`,
`packages/contracts/src/execution.ts`, agent-tools `tools.ts`/`cards.ts`/`instructions.ts`.

## 0. Findings

### 0.1 Device probes (emulator-5554, Android 16 / API 36, `google/sdk_gphone64_arm64/emu64a:16/BE4B.251210.005/14574095`)
ZN4227H5VV was **not connected**: repeat §6 on it before calling Gate B done (OEM Toybox can differ).

**Identity caveat.** The installed `dev.morph0` is the release build (`run-as: package not debuggable`), so
`run-as dev.morph0` was impossible without uninstalling it (A2 verification is using the device). And `run-as`
is not the app identity anyway: it runs in **`u:r:runas_app`**, not `untrusted_app`. Two sources were used:
- Applet/flag semantics: `adb shell "printf … | run-as <another debuggable pkg> /system/bin/toybox …"` (same
  binary, same uid class; semantics don't depend on domain).
- Real app identity: a throwaway APK (`dev.morph0.probe`, targetSdk 36, built with aapt2/d8 in the opencode temp
  dir, now uninstalled) running `ProcessBuilder("/system/bin/toybox", …)` with `environment().clear()` from an
  Activity thread, and from a `android:isolatedProcess="true"` Service. Logged with tag `M0PROBE`.

**Exec is allowed from both domains** (`/system/bin/toybox` is `u:object_r:toolbox_exec:s0`, 0755):

| | `untrusted_app` (uid 10237) | `isolated_app` (uid 99001) |
|---|---|---|
| `toybox --version` | `toybox 0.8.12-android`, exit 0 | same |
| `grep -F -n -e alp` stdin | `1:alpha`, exit 0 | same |
| grep no match | exit 1, empty | same |
| `head -n 2`, `wc -l`, `sha256sum` stdin | correct | correct |
| `ls /data/data` | Permission denied | Permission denied |
| `ls /sdcard` | **lists top-level dirs** | Permission denied |
| `cat /proc/version` | Permission denied | Permission denied |
| `cat <own filesDir file>` | works | n/a (no files) |
| avg of 20 `wc -l` runs | **10.8 ms** | 9.3 ms |
| `tail -f /dev/null` then `destroyForcibly()` | gone, exit 143 (SIGTERM), 102 ms (waitFor's 100 ms poll) | same |

So a native child with a path operand reaches more than the scope (e.g. `/sdcard` names, its own `filesDir`,
other Conversations): §5's "no path operands, stdin only" is load-bearing. `isolatedProcess` works on API 36 and
loses even `/sdcard`, but needs Binder + `ParcelFileDescriptor` pipes for stdin/stdout (see §1.9).

**Applets** (`toybox` list on this build): all of `grep head tail wc sort uniq cut tr sha256sum base64 cat diff
find ls stat nl tac rev comm` present. Also present and **never to be used**: `sh`-adjacent `env xargs timeout
nohup setsid nsenter chroot runcon sed vi tar cpio nc netcat ping kill pkill …`.

**Flag behaviour over stdin** (every applet accepts a trailing `--`; with no file operand all read stdin):
- grep: `-F -E -i -v -w -x -c -o -n -m N -A/-B/-C N -e PAT` (repeatable) work. Exit 0 match, **1 no match**
  (also `-c` prints `0` with exit 1), 2 error (`bad regex '(a|b': parentheses not balanced`). No `-P`.
  `-H` prints `(standard input):`. **`--color=never` emits ANSI colours** (0.8.12 bug): never pass `--color`;
  non-tty stdout is uncoloured. A newline inside one `-e` pattern splits it into two patterns. Binary input is
  printed raw (no "Binary file matches"); `-I` exists. `-i` doesn't fold non-ASCII (`HÉ` ≠ `hé`). `-e ''`
  matches all. Pathological regexes (`^(a+)+$`, BRE backrefs) returned instantly here (bionic regex), but rely on
  the deadline, not on that. Leading-dash patterns are safe after `-e`. `-r/-R/-f/-M/-S` read paths: forbidden.
- head/tail: `-n N`, `-c N`, `tail -n +N` work; `head -n -2` rejected; huge N → "Math result not
  representable", exit 1. No trailing newline is preserved.
- wc: `-l -w -c -m` work; `-m` counts UTF-8 chars (`héllo\n` = 6, `-c` = 7). Prints a bare number for one flag.
- sort: `-f -r -n -u -s -V -c -t C -k F,F` work; byte order (`B` before `a`); no `-h`. **`-o FILE` wrote a
  file into the app's cwd** (probe file removed): forbidden, and a reason argv is built, never forwarded.
- uniq: `-c -d -u -i` work; `-i -c` prints the **last** line of a group (`2 A`), GNU prints the first.
- cut: `-d C -f LIST`, `-s`, `-c` (UTF-8 aware), `-b` work.
- tr: `-d -s -c`, ranges and `[:lower:]` work, **byte-based**: `tr é e` → `heello`. Restrict sets to ASCII.
- sha256sum: `<hex>  -`; `-b` prints hex only. base64: encode, `-w 0`, `-d`; **`-d` on invalid input prints a
  partial result with exit 0** (`aGV!!sbG8K` → `he`).
- cat has no `-n` (`nl` exists). diff exists but needs two path operands: broker implements it.

### 0.2 What A2 gives B (read, not changed)
- Scope = `(conversationId, app?)` picked by the Host; `/workspace` = `store/apps/<app>/draft` (else `stable`) or
  `workspaces/<conv>/work`; `/inputs` = `AttachmentStore.committedRefs(conv)` by `workspacePath` →
  `originalOf(conv,id)`; `/outputs` = `workspaces/<conv>/outputs`; `/tmp` per run
  (`ExecutionWorkspace.kt:118-179`). But A2 resolves scope **inside `stage()`, which copies**; B only reads, so
  it needs the resolution without the copy (§2.1 refactor).
- Regexes: `DraftRules.SOURCE_PATH/APP_ID` (`:21-29`), `INPUT_NAME`, `SEGMENT` (`:451-453`, private), NOFOLLOW
  `walk` (`:403-414`), `deleteTree`, `sha256`.
- Threads/locking: `ExecutionRuns` (`ExecutionCalls.kt:29-186`): `busy` keys `conv:<id>`/`app:<id>`, `runs` by
  runId, `cancel(runId)`, executors `io` (files.*) and `python`. `RUN_ID = ^py-…` (`ExecutionWorkspace.kt:449`).
- Host calls: `execution.runPython` (long call, `{timeout:0}`), `execution.cancel {runId}`,
  `execution.deleteConversation` (`host-calls.json:2471-2560`); TS `createExecution(call, longCall)` sends cancel
  on abort (`host/execution.ts`).
- Tools: schemas in `packages/contracts/src/tools.ts` (`AgentToolParams` + `AGENT_TOOLS`, plain JSON Schema,
  no TypeBox); impl `run[name]` in agent-tools `tools.ts:115-246`; cards `cards.ts` (`runningCard`, `doneCard`,
  details must be small and self-sufficient); prompt rule list `instructions.ts:16-37`.
- No `androidTest` source set; device checks are `scripts/e2e-*.sh` with the scripted Agent
  (`host/scripted-agent.ts`, fixtures in `packages/agent-tools/test/fixtures/`) and a debug APK + `run-as`.

## 1. Design decisions

1. **Read-only in v1.** No adapter writes a file (no `sort -o`, no `/outputs` writes, no base64 decode to a
   file). So `run_command` never stages or commits: it opens files in place. Writes stay in `execute_python`.
2. **Scope reuse.** A new `WorkspaceScope` (extracted from `ExecutionWorkspace`) maps logical roots to native
   dirs for `(conv, app?)`; `stage()` and `run_command` both use it. `/tmp` and `/python` are not offered to
   `run_command` (per-run / runtime-only). Mount → root: `/workspace` (Draft or Stable or `work/`),
   `/outputs` (`workspaces/<conv>/outputs`), `/inputs` (virtual: name → `originalOf`, a flat directory).
3. **Paths.** The model gives logical paths (`/workspace/lib/a.ts`, `lib/a.ts` relative to `/workspace`,
   `/inputs/x.csv`, `/outputs/r.csv`). `ScopedPaths.resolve` rejects: empty, > 500 chars, NUL/control chars,
   `\`, `.`/`..`/empty segments, a segment failing `SEGMENT` (or `INPUT_NAME` under `/inputs`), unknown mount.
   Then it walks every component with `Files.readAttributes(NOFOLLOW_LINKS)`: a link or special file anywhere →
   `denied`. **Open-then-verify**: open the final file (`FileInputStream`), then `Os.fstat(fd)` and compare
   `st_dev/st_ino` with the NOFOLLOW `lstat` of the path and `S_ISREG`: mismatch → `denied`. The open fd is what
   gets streamed, so a later swap/rename can't redirect it. Resolution + open run on `io` (atomic w.r.t. every
   AppStore write, as A2's commit); streaming runs off `io`.
4. **Two backends behind one registry.**
   - Broker (Kotlin, no process): `ls`, `stat`, `find`, `cat`, `diff`.
   - Toybox over stdin: `grep`, `head`, `tail`, `wc`, `sort`, `uniq`, `cut`, `tr`, `sha256sum`, `base64` (encode).
   - Broker fallbacks when the probe disables a Toybox adapter: `head`, `tail`, `wc`, `sha256sum`, `base64`,
     `grep` with `mode:"fixed"` (exact Kotlin equivalents). No fallback (→ `unsupported`, "use execute_python"):
     `grep` regex, `sort`, `uniq`, `cut`, `tr`. Never a regex engine in-process (java.util.regex can't be
     interrupted: ReDoS would hang the `command` thread).
5. **argv.** `[ "/system/bin/toybox", "<applet>", <flags from enums/ints>, "--", <validated operands> ]`, never
   a file operand, never `sh -c`, PATH or a model-supplied name. Model strings that reach argv: grep patterns
   (always as `-e <p>`), `cut` delimiter (one ASCII char, not `\n`), `tr` sets (ASCII printable, ≤ 256, after
   `--`), `sort -t` separator (one ASCII char). Numbers are bounded ints rendered by Kotlin. `ArgvBuilder` asserts
   `argv[0] == TOYBOX && argv[1] in APPROVED` and that no element starts with `-` after `--`/`-e` except by
   construction.
6. **Process.** `ProcessBuilder(argv)`, `environment().clear()` then `LC_ALL=C.UTF-8` only, `directory(File("/"))`
   (cwd gives nothing: no path operands), `redirectErrorStream(false)`. Three threads on a `command` pool: stdin
   pump (fd → process, ≤ `MAX_STDIN` = 25 MiB total, `IOException`/EPIPE after early exit = normal), stdout and
   stderr drains into bounded buffers (stdout keep 16 KiB for the model, stderr 4 KiB; once stdout passes
   64 KiB the drain stops keeping, keeps reading to `/dev/null`-like discard up to 1 MiB, then kills: `truncated`).
   Deadline: default 10 s, max 30 s (`timeoutMs` 1000..30000); on deadline/cancel `destroy()`, `waitFor(500ms)`,
   then `destroyForcibly()`; join the drains; status `timeout`/`cancelled`. Exit 143/137 after our kill is ours.
   Output decoded as UTF-8 with replacement; grep/`tail` on binary input: the broker sniffs the first 8 KiB for
   NUL and skips/refuses binary files (`grep` reports `binary, skipped`).
7. **Exit codes.** grep: 0 → `ok, matched:true`; 1 → `ok, matched:false` ("No matches"); ≥2 → `error` with
   stderr (bad regex). `sort -c` not offered. Others: 0 → `ok`, else `error`. Parsed results where cheap: `wc` →
   `count`, `sha256sum` → `hex` (strip `  -`), grep `-c` → `count`.
8. **Capability probe.** `ToyboxProbe` runs once per process lazily (first run_command) on the `command` thread:
   `toybox` (applet list), then one golden case per adapter (input → exact expected stdout/exit, the §0.1 table;
   ≈15 runs × ~10 ms). Adapter enabled iff its case matches. Cached as
   `noBackupFilesDir/execution/toybox-capabilities.json` `{key, version, applets, adapters:{grep:{ok,flags}…}}`,
   key = `Build.FINGERPRINT + toybox size + mtime + PROBE_VERSION`. Missing binary / exec `IOException` →
   all Toybox adapters off, fallbacks only. A runtime mismatch (unexpected exit 2 "Unknown option") marks that
   adapter off for the process and answers via fallback or `unsupported`. The system prompt does **not** list
   per-device capabilities (stable prompt); an unsupported command answers with what to use instead.
9. **Trust model (ADR).** v1 runs Toybox as a child of the app process (`untrusted_app`, same uid): **not a
   security boundary**. Safety comes from: fixed executable, typed argv, no path operands, fds opened by the
   broker, cleared env, bounded streams, deadline. A Toybox parser bug fed hostile stdin could act as the app.
   `isolatedProcess` works (§0.1) and is the defense-in-depth follow-up (B2): an `IsolatedToybox` Service
   behind the same `ProcessExecutor` interface, receiving stdin/stdout as `ParcelFileDescriptor` pipes over AIDL.
   Not in v1: service lifecycle, cross-process cancel and a cold bind (~tens of ms) for little gain while no path
   operands exist. Never escalate to raw command execution.
10. **Concurrency.** run_command uses `ExecutionRuns`' `busy`/`runs` so a `/workspace` without `app` isn't read
    while Python writes it live: it claims `conv:<id>` (and `app:<id>`) for its short life, `denied` when busy.
    Its own single-thread `command` executor (separate from `python`: a 30 s Python run must not block a grep).
11. **Cancel.** runId `cmd-<base36 time>-<base36 rand>`; `execution.cancel` accepts `^(?:py|cmd)-…` and finds
    either kind. TS reuses the abort → cancel pattern.
12. **Limits.** grep over a directory: ≤ 200 files, ≤ 25 MiB total stdin, per-file Toybox run (correct line
    numbers; ~10 ms each), output prefixed `path:` by the broker; `maxMatches` ≤ 1000 (`-m`), context ≤ 5. `ls/find`
    ≤ 1000 entries, depth ≤ 8. `cat` ≤ 64 KiB. `diff` inputs ≤ 1 MiB each, ≤ 2000 lines each (Myers, O(ND) with a
    D cap; over cap → "files differ (too different to show)"). Tool text ≤ 16 KiB (§3.3).

## 2. Contracts

### 2.1 `packages/contracts/src/command.ts` (new; export from `index.ts`)
```ts
export type CommandName = "ls" | "stat" | "find" | "cat" | "head" | "tail" | "grep" | "wc" | "sort" | "uniq"
  | "cut" | "tr" | "sha256sum" | "base64" | "diff";
/** Paths are logical: /workspace/…, /inputs/<name>, /outputs/…, or relative to /workspace. */
export type CommandRequest =
  | { command: "ls"; path?: string; recursive?: boolean; maxDepth?: number; glob?: string; maxResults?: number }
  | { command: "stat"; path: string }
  | { command: "find"; path?: string; name?: string; type?: "file" | "dir"; maxDepth?: number; maxResults?: number }
  | { command: "cat"; path: string; maxBytes?: number }
  | { command: "head"; path: string; lines?: number; bytes?: number }
  | { command: "tail"; path: string; lines?: number; bytes?: number; fromLine?: number }
  | { command: "grep"; path: string; patterns: string[]; mode?: "fixed" | "regex"; ignoreCase?: boolean;
      invert?: boolean; wholeWord?: boolean; wholeLine?: boolean; count?: boolean; onlyMatching?: boolean;
      lineNumbers?: boolean; maxMatches?: number; context?: number; glob?: string; recursive?: boolean }
  | { command: "wc"; path: string; mode: "lines" | "words" | "bytes" | "chars" }
  | { command: "sort"; path: string; reverse?: boolean; numeric?: boolean; version?: boolean; ignoreCase?: boolean;
      unique?: boolean; stable?: boolean; separator?: string; keyField?: number }
  | { command: "uniq"; path: string; mode?: "all" | "duplicates" | "unique"; count?: boolean; ignoreCase?: boolean }
  | { command: "cut"; path: string; delimiter?: string; fields?: FieldRange[]; chars?: FieldRange[]; onlyDelimited?: boolean }
  | { command: "tr"; path: string; from: string; to?: string; delete?: boolean; squeeze?: boolean; complement?: boolean }
  | { command: "sha256sum"; path: string }
  | { command: "base64"; path: string }               // encode only in v1
  | { command: "diff"; left: string; right: string; context?: number };
export type FieldRange = { from: number; to?: number };   // to omitted = to end of line
export type CommandBackend = "toybox" | "broker";
export interface CommandResult {
  status: ExecutionStatus;            // reuse; grep no-match is "ok" with matched:false
  command: CommandName;
  backend?: CommandBackend;
  exitCode?: number;
  stdout: string; stderr: string; truncated: boolean; durationMs: number;
  matched?: boolean;                  // grep
  count?: number;                     // wc, grep count
  files?: number;                     // grep over a directory: files searched
  message?: string;                   // denied/unsupported reason, ≤ 300 chars
}
export type RunCommandRequest = { conversationId: string; app?: string; request: CommandRequest; timeoutMs?: number };
// Execution gains: runCommand(request: RunCommandRequest, signal?: AbortSignal): Promise<CommandResult>
export const COMMAND_RUN_ID = /^cmd-[a-z0-9]+-[a-z0-9]+$/;
export const MAX_COMMAND_TIMEOUT_MS = 30_000; export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const MAX_GREP_PATTERNS = 16; export const MAX_PATTERN_LENGTH = 1000; // no "\n", no NUL
```
Keep the union and Kotlin's parser in step with `packages/contracts/schemas/command-requests.examples.json`
(valid + invalid cases), loaded by both the TS schema test and a JVM test (as `draft-rules.examples.json` does).

### 2.2 Tool schema (`packages/contracts/src/tools.ts`)
`AgentToolParams.run_command: { app?: string; timeoutMs?: number } & CommandRequest`: flat, so the model writes
`{command:"grep", path:"/inputs/a.csv", patterns:["foo"]}`. Schema: `{type:"object", required:["command"],
oneOf:[…one branch per command, each with "command":{const:…}, its own required/properties,
additionalProperties:false, plus app and timeoutMs]}`. Check Pi's validator handles `oneOf` with `const`
discriminators (pi-agent-core 1.7.0 uses its own JSON Schema check: verify in a TS test; if `oneOf` errors are
unreadable, fall back to a flat schema `command: {enum}` + all optional properties, with per-command validation
in `run_command` throwing Agent-readable messages; Kotlin validates either way).
Description (≈ 400 chars): "Fast read-only text commands on this Conversation's files, without Python:
ls/stat/find (list), cat/head/tail (read part of a file), grep (search; fixed text by default, regex with
mode:"regex"; no match is not an error), wc, sort, uniq, cut, tr, sha256sum, base64, diff (two files).
Paths: /workspace (with app: that Mini App's Draft), /inputs/<name>, /outputs. No pipes, no shell, no writes:
for multi-step work use execute_python. Output ≤ 16 KB."

### 2.3 Host calls (`packages/contracts/schemas/host-calls.json` + examples)
- `execution.runCommand` (`kind:"call"`, `owner:"android-shell"`): request `{runId (COMMAND_RUN_ID, ≤40),
  conversationId, app?, request: {$ref commandRequest}, timeoutMs? 1000..30000}`; reply `{$ref commandResult}`.
  Long call (`{timeout:0}` on the TS side; Kotlin bounds it at 30 s + 1 s).
- `$defs.commandRequest` (the oneOf) and `$defs.commandResult` (stdout/stderr `maxLength` 16384, no native
  paths: a test asserts no example contains `/data/` or `/storage/`).
- `execution.cancel.request.runId.pattern` → `^(?:py|cmd)-[a-z0-9]+-[a-z0-9]+$`.

## 3. Implementation, file by file

### Kotlin, `android/app/src/main/java/dev/morph0/shell/` (pure JVM unless noted)
1. **`WorkspaceScope.kt`** (new; extracted from `ExecutionWorkspace`): `class WorkspaceScope(storeRoot,
   attachments, workspacesRoot)` with `fun roots(conv, app?): ScopeRoots` (`workspace: File`, `baseKind`,
   `outputs: File`, `inputs: Map<String, File>`); move `SEGMENT`, `INPUT_NAME`, `walk`, `appDir`, `base()` here
   (internal). `ExecutionWorkspace.stage` calls it, behaviour unchanged (A2 tests stay green: the extraction is
   the first commit, separate).
2. **`ScopedPaths.kt`** (new): `sealed class Logical { Workspace(rel), Input(name), Output(rel) }`,
   `fun parse(path: String): Logical` (rules §1.3, throws `CommandDenied`), `fun open(roots, logical):
   OpenedFile(fd stream, size, logicalPath)` with the NOFOLLOW walk + `fstat` check behind an injectable
   `FileIdentity` (`Os.fstat`/`Os.lstat` on device; `Files.readAttributes(..., "unix:ino")`-style fake on JVM),
   `fun list(roots, logical, depth, glob, max)` (NOFOLLOW, links reported as `link` entries never followed).
   Globs: own matcher (`*`, `?`, `**`, `[abc]`), no `FileSystem.getPathMatcher` regex surprises; ≤ 200 chars.
3. **`CommandAdapters.kt`** (new): the registry.
   ```kotlin
   sealed interface CommandRequest { val name: String }  // one data class per union member
   fun parseCommand(data: Map<*, *>): CommandRequest      // mirrors $defs.commandRequest, throws IllegalArgumentException
   sealed interface Plan
   data class ToyboxPlan(val applet: String, val argv: List<String>, val inputs: List<Logical>,
                         val interpret: (ProcessOutcome) -> CommandOutcome) : Plan
   data class BrokerPlan(val run: (ScopeRoots, Deadline) -> CommandOutcome) : Plan
   object CommandAdapters { fun plan(req, caps: ToyboxCapabilities): Plan }   // picks toybox, fallback or Unsupported
   object ArgvBuilder  { fun grep(r): List<String>; fun head(r)…; const val TOYBOX = "/system/bin/toybox";
                         val APPROVED = setOf("grep","head","tail","wc","sort","uniq","cut","tr","sha256sum","base64") }
   ```
   e.g. grep → `[TOYBOX,"grep", "-F"|"-E", "-i"?, "-v"?, "-w"?, "-x"?, "-c"?, "-o"?, "-n"?, "-m",N?, "-C",N?,
   ("-e",p)…]` (no `--` needed: no operands; no `--color`, `-r`, `-f`, `-H`); wc → `[…,"wc","-l","--"]`;
   tr → `[…,"tr","-d"?, "-s"?, "-c"?,"--",from,to?]`; cut → `["-d",c,"-f","1,3-","-s"?,"--"]`.
4. **`BrokerCommands.kt`** (new): `ls`, `stat` (type, size, mtime ISO; no hash: that's `sha256sum`), `find`, `cat` (UTF-8 with replacement, binary → "binary file, N bytes"), `diff` (unified, Myers with
   cap), fallbacks `head`/`tail` (tail via `RandomAccessFile` backward scan), `wc`, `sha256sum`
   (`MessageDigest`), `base64` (`java.util.Base64`, 76-col lines like Toybox), `grepFixed` (line split, `contains`
   / `equals(ignoreCase)` ASCII-only fold to match Toybox). Every loop checks the `Deadline`/cancel flag.
5. **`ProcessExecutor.kt`** (new): `interface ProcessExecutor { fun start(argv: List<String>, env: Map<String,String>): RunningProcess }`,
   `interface RunningProcess { stdin; stdout; stderr; waitFor(ms): Boolean; exitCode(); destroy(); destroyForcibly() }`;
   `JvmProcessExecutor` (ProcessBuilder; asserts `argv[0]==TOYBOX`); `fun runBounded(exec, argv, input:
   InputStream?, limits, deadline, cancelled): ProcessOutcome(exit, stdout, stderr, truncated, killedBy)` with the
   three pumps on a passed `Executor` (§1.6).
6. **`ToyboxProbe.kt`** (new): golden cases table, `fun probe(exec): ToyboxCapabilities`,
   `class CapabilityCache(file, key: () -> String)`; key from `Build.FINGERPRINT` is injected from
   `MainActivity` (keeps the class JVM-pure).
7. **`CommandCalls.kt`** (new): `class CommandRuns(scope: WorkspaceScope, runs: ExecutionRuns /*busy+cancel*/,
   exec: ProcessExecutor, caps: () -> ToyboxCapabilities, io: Executor, command: Executor, pumps: Executor,
   clock)`. Pipeline: handler validates (`parseCommand`) + claims keys → `io{ roots + open fds }` →
   `command{ plan → run (toybox per file / broker) → result map }` → release, reply. `registerCommandCalls(router,
   runs)` adds `execution.runCommand`. `ExecutionRuns` gains a tiny `claim(keys, runId, onCancel)`/`release`
   API so both kinds share busy keys and `execution.cancel` (RUN_ID regex widened).
8. **`MainActivity.kt`**: `command` single-thread executor + a 3-thread `pumps` pool, `CommandRuns(...)`
   wired after `executionRuns`; shutdown in `onDestroy` with `cancelAll()`.

### TS
9. **`packages/contracts/src/command.ts`** (2.1), **`execution.ts`** (`Execution.runCommand`), **`tools.ts`**
   (2.2), **`schemas/host-calls.json`** + examples (2.3), **`schemas/command-requests.examples.json`** (new).
10. **`packages/contracts/src/fakes/execution.ts`**: `FakeExecution.runCommand` with a script of
    `Partial<CommandResult>`, records requests/signals; pre-aborted → `cancelled`.
11. **`host/execution.ts`**: `runCommand` like `runPython` (`newCommandRunId()` → `cmd-…`, longCall, abort →
    `execution.cancel`).
12. **`packages/agent-tools/src/tools.ts`**: `LABELS.run_command = "Ran a command"`; `run_command: async
    ({app, timeoutMs, ...request}, signal)`: no edit lock (read-only), works after the stopping rule, never
    touches `changed`; missing `execution` → unsupported reply; `commandReport(result)` text: grep no-match →
    "No matches for … in …"; `count`/`hex` first; stdout fenced; truncated note; `commandDetails` =
    `{command, status, matched?, count?, files?, truncated, durationMs, path}` (no stdout).
13. **`packages/agent-tools/src/cards.ts`**: running `Running \`grep\` on \`/inputs/a.csv\`…`; done
    `Searched \`a.csv\`: 12 matches` / `: no matches` (not a problem) / `Counted lines in …: 42` / `Listed
    \`/workspace\`` / `Ran \`sort\`: not available on this device` (problem only for error/timeout/denied/unsupported).
14. **`packages/agent-tools/src/instructions.ts`**: replace the execute_python line with a short policy:
    "For quick reads, searches and counts use run_command (grep/head/tail/wc/ls/find…; one file or directory, no
    pipes); read_file/edit_file for source edits; execute_python for multi-step work, JSON/CSV processing,
    calculations and writing files. Don't use Python to read one short file." Update `instructions.test.ts`.
15. **`docs/adr/00NN-toybox-command-broker.md`** (new): trust model §1.9, stdin-only, probe, isolatedProcess
    finding + B2. GLOSSARY: no new user-facing term needed ("command broker" stays implementation language).

## 4. Tests

### 4.1 Kotlin JVM (`./gradlew :app:testDebugUnitTest`), `android/app/src/test/java/dev/morph0/shell/`
- **`FakeProcessExecutor`** (test helper): records every argv/env/cwd; scripted behaviour per applet (fixed stdout,
  exit, echo stdin, never-exits, floods stdout, exits before reading stdin, ignores destroy until forcibly).
  Fails the test if `argv[0] != "/system/bin/toybox"` or `argv[1] !in APPROVED`.
- **`ArgvBuilderTest`**: golden argv per adapter and option; patterns always behind `-e`; `--` before tr sets;
  no request yields a path, `--color`, `-r`, `-f`, `-o`, `-R`, `-M`, `-S`; ints clamped/rejected (negative
  lines, `head -n` > 10^7); cut list rendering (`[{1},{3}]` → `1,3`, `{from:2}` → `2-`).
- **`CommandRequestParseTest`**: loads `command-requests.examples.json`; unknown command (`sh`, `rm`,
  `../toybox`, `GREP`, `grep;id`), extra properties, `patterns` with `\n`/NUL/empty list/17 items/1001 chars,
  multi-char delimiter, non-ASCII tr set → `IllegalArgumentException`.
- **`ScopedPathsTest`** (temp dirs, real `WorkspaceScope`): `..`, `/workspace/../x`, `//etc`, `/data/…`,
  `/proc/self/environ`, `/tmp/x`, `/python/x`, `~`, `\`, NUL, `-rf`-named files (allowed as a name, and harmless
  because names never reach argv), hidden `.x`, symlink file and symlink dir in Draft/work/outputs → `denied`;
  hardlinked file in `work` (allowed: regular, inside scope; documented), FIFO → `denied`; other Conversation's
  attachment name → not found; with `app` reads Draft, without Draft reads Stable; swap the Draft dir after
  `open` → the stream still yields the old bytes and nothing outside; identity mismatch (fake `FileIdentity`) →
  `denied`.
- **`ProcessRunnerTest`**: stdout over cap → truncated, process killed, threads end; stderr cap; process exits
  before stdin is fed (EPIPE swallowed, outcome intact); never-exits → `timeout` at the deadline (fake clock),
  `destroy` then `destroyForcibly`; cancel mid-run → `cancelled`; env is exactly `{LC_ALL=C.UTF-8}`; cwd `/`;
  invalid UTF-8 output → replacement chars; no thread leak (pump executor idle after each case).
- **`CommandAdaptersTest`**: grep exit 0/1/2 normalisation (`matched`, `count` from `-c` with exit 1), wc/sha
  parsing, directory grep: per-file runs, `path:` prefix, binary skip, 200-file cap, glob; probe-disabled adapter
  → fallback (head/tail/wc/sha/base64/grep fixed) with identical output to the golden Toybox output, or
  `unsupported` for sort/uniq/cut/tr/grep regex.
- **`BrokerCommandsTest`**: ls/find depth/max/glob, links listed not followed; stat; cat binary; diff (same,
  small change, cap), tail on a 25 MiB file without loading it.
- **`ToyboxProbeTest`**: all goldens pass → all on; one wrong output → that adapter off; exec throws → all off;
  cache hit on same key skips probing; key change re-probes; corrupt cache file → re-probe.
- **`CommandCallsTest`** (Queue executors as `ExecutionCallsTest`): replies validate against
  `$defs.commandResult` (`HostCallSchemas`); busy `conv:` key (Python run in flight) → `denied`; cancel with a
  `cmd-` id; `execution.cancel` still works for `py-`; no native path in any reply (assert no `tmp.root` substring).
- **Optional integration** `ToyboxIntegrationTest`: runs the real `JvmProcessExecutor` against
  `MORPH0_TOYBOX` (a host Toybox build, e.g. Linux CI `apt install toybox`, with `TOYBOX` constant overridable
  in tests only); `Assume`-skipped when unset (no Toybox on macOS here).

### 4.2 TS (`scripts/nsh test` / pnpm)
- `contracts/test/host-calls.test.ts`: new examples; `cmd-`/`py-` cancel ids; result has no native path.
- `contracts/test/command.test.ts` (new): every valid example passes `AGENT_TOOLS.run_command.parameters` and
  every invalid one fails; Pi's validator gives a readable error for a wrong field on one branch.
- `contracts/test/fakes.test.ts`: `FakeExecution.runCommand`.
- `host/execution.test.ts`: runId format, longCall, abort → `execution.cancel {runId}`, pre-aborted → no call.
- `agent-tools/test/tools.test.ts` `describe("run_command")`: conversationId passed, `app` forwarded, no lock
  taken (works while another Conversation holds the lock, and after STOPPED), no `changed` entry, grep
  no-match text is not an error, unsupported text names execute_python, truncation note.
- `agent-tools/test/cards.test.ts`: cards per command/status; rebuilt-from-details equals live.
- `agent-tools/test/instructions.test.ts`: `- run_command: ` listed; the decision-policy line present.

## 5. Adversarial fixture set (`android/app/src/test/resources/command-fixtures/`, mirrored into the device fixture)
`workspace/`: `App.tsx`, `lib/data.ts`, `-rf.ts`, `--help.ts`, `a;id.txt`-style names rejected by `SEGMENT`,
`notes.txt` with `$(id)`, backticks, `|`, `>` lines; `big.log` (generated: 30 MiB, stdin cap); `bin.dat` (NULs);
`latin1.txt` (invalid UTF-8). Built at test time: symlink `link -> /etc/hosts`, dir symlink `up -> ..`, FIFO,
hardlink. `inputs/attendance.csv` (C1 fixture). `outside/secret.txt` sentinel (sibling Conversation and
`store/` root): every test asserts it is never opened (fake `FileIdentity` records opens) and never appears in
output. Requests: commands `sh`, `toybox`, `/system/bin/sh`, `grep ; rm`, patterns `-r`, `--include=*`,
`-f/etc/passwd`, `(a|b`, `^(a+)+$`, `a{1,1000}{1,1000}`, 16×1000-char patterns, paths listed in ScopedPathsTest.

## 6. Device check: `scripts/e2e-command.sh` (modelled on `scripts/e2e-agent.sh`)
Prereq: debug APK built once (installing it needs the release `dev.morph0` uninstalled: coordinate with A2
verification), `ANDROID_SERIAL` = emulator-5554, then ZN4227H5VV.
1. Scripted Agent fixture `packages/agent-tools/test/fixtures/command-inspect.json`: attach the CSV (or seed
   `/inputs` via the existing attachment fixture path), then `run_command {grep, path:"/inputs/attendance.csv",
   patterns:["Leave"], count:true}` → `{grep … patterns:["zzz-none"]}` → `{head … lines:3}` → `{wc … mode:"lines"}`
   → `{ls, path:"/workspace"}` → `{grep, path:"/inputs/attendance.csv", patterns:["^(a+)+$"], mode:"regex"}` →
   `{sort …}` → `execute_python {code:"print(1)"}` (latency comparison) → text.
2. Assert cards: `Searched …: N matches` (N equals the fixture's known count), `no matches` not red, head lines
   equal the fixture's first 3, wc equals `wc -l` of the fixture computed on the Mac.
3. `run-as dev.morph0 cat no_backup/execution/toybox-capabilities.json`: key contains `ro.build.fingerprint`,
   all v1 adapters `ok:true` on API 36; logcat `morph0` has `perf command grep … ms` lines; record p50 small-file
   latency (expect ~5-15 ms) vs warm and cold `perf python run`.
4. Identity: logcat line from the first probe `toybox ctx=u:r:untrusted_app…` (log `/proc/self/attr/current`
   once at probe time, debug builds only) proving it ran from the app, not `runas_app`/`shell`.
5. Cancellation: a scripted `grep` over a generated 25 MiB `/workspace` log with Stop pressed → `cancelled` card
   < 1 s; `adb shell ps -A -o PID,PPID,NAME` shows no toybox child of the `dev.morph0` pid.
6. Negative: fixture request `{cat, path:"/data/data/dev.morph0/files/store/auth.json"}` and `{ls, path:"/sdcard"}`
   → `denied` cards; logcat has no `FATAL`/`ANR`.

## 7. Order of work
1. Extract `WorkspaceScope` from `ExecutionWorkspace` (A2 tests green; commit alone).
2. Contracts (2.1–2.3, examples) → TS contract tests green.
3. Kotlin: `ScopedPaths`, `ArgvBuilder`/`CommandAdapters`, `ProcessExecutor`, `BrokerCommands`, `ToyboxProbe`,
   `CommandCalls` + JVM tests (fake executor first, then optional integration).
4. TS: fake, `host/execution.ts`, agent-tools tool/cards/instructions + tests.
5. ADR. 6. `e2e-command.sh` on emulator, then ZN4227H5VV; record latency table in the ADR.

## 8. Open questions for the user
- **Flat vs `oneOf` tool schema**: `oneOf` is precise but depends on Pi's validator messages (test decides).
- **base64 decode**: v1 is encode-only (Toybox decode is silently lossy on bad input). Add strict decode
  (validated by the broker) later, with output to `/outputs` once run_command may write.
- **isolatedProcess (B2)**: feasible on API 36; worth doing before adding any applet that takes a path operand.
  Needs a check on minSdk 26-era devices / OEMs.
- **Hardlinks in `/workspace`** (no `app`): readable as regular files; Python can't create them (A2 guard), so
  only Host code could. Accept, or reject `st_nlink > 1` outside `/inputs`?
