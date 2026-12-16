#!/usr/bin/env bash
# Emulator check of #60, a Mini App's own files and SQLite databases, with the scripted Agent
# (host/scripted-agent.ts), no ChatGPT account. One Mini App (storage-check) writes text, appends, writes
# bytes, lists and deletes a scratch folder, opens a database, creates a table and an index, inserts with bound parameters (a bigint and a blob),
# runs a batch that fails half way, queries, and tries five escapes; it shows one status line. Checks:
#   1. run_draft runs it on Draft data: draft-data/files holds its files and notes.db, data/ doesn't;
#   2. app_files and app_sql: the Agent lists, reads and queries the Draft data, seeds the persistent data
#      (a file and a database) and deletes a Draft file; the Draft's writes never reached Stable data;
#   3. Keep: draft-data goes, the seeded data stays;
#   4. the Stable runs on the real data (the seed is there), and after a force-stop it's all still there;
#   5. no -journal, -wal or -shm file is ever left;
#   6. an edit's Draft runs on a copy (Stable unchanged), app_sql sees both, discard_draft removes the copy;
#   7. no crash, no ANR.
# The escapes must come back invalid_path (a path out, an absolute path, another app's folder), unsupported
# (ATTACH) and too_large (9 MiB in one call). Prints each turn's time.
#
#   ANDROID_SERIAL=emulator-5560 scripts/e2e-app-storage.sh            build the debug APK, install, check
#   ANDROID_SERIAL=emulator-5560 scripts/e2e-app-storage.sh --no-build  check the debug APK already built
# It clears the app's data (pm clear): emulators only.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the emulator's adb serial (adb devices)"
case "$ANDROID_SERIAL" in emulator-*) ;; *) die "e2e-app-storage clears app data (pm clear): emulators only" ;; esac
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APP=storage-check
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
DIR="files/store/apps/$APP"
ESCAPES="invalid_path,invalid_path,invalid_path,unsupported,too_large"

if [ "${1:-}" != "--no-build" ]; then
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  "$ROOT/scripts/build-compiler.sh" >/dev/null
  "$ROOT/scripts/build-execution.sh" >/dev/null
  echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --no-daemon -q assembleDebug)
fi
[ -f "$APK" ] || die "no APK at $APK"

"$ADB" wait-for-device
until [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do sleep 2; done

fail() { echo "✗ $*" >&2; "$ADB" logcat -d -s morph0:* nsh:* | tail -30 >&2; exit 1; }
trap '"$ADB" shell run-as "$PKG" rm -f files/store/test/codex-script.json >/dev/null 2>&1 || true' EXIT
as_app() { "$ADB" shell "run-as $PKG sh -c '$1'" 2>/dev/null | tr -d '\r'; }
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk 'NF == 4 { print int(($1+$3)/2), int(($2+$4)/2) }' || true
}
centre_id() { centre_of "resource-id=\"$1\""; }
shows() { grep -qE "$1" <<<"$(screen)"; }
wait_for() { # wait_for REGEX [tries]
  for _ in $(seq 1 "${2:-40}"); do shows "$1" && return 0; sleep 0.5; done
  return 1
}
tap_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input tap $at; }
tap_text() { local at; at="$(centre_of "(text|content-desc)=\"$1\"")"; [ -n "$at" ] || fail "nothing reads '$1'"; "$ADB" shell input tap $at; }
type_into() { tap_id "$1"; "$ADB" shell input text "${2// /%s}"; wait_for "text=\"$2\"" || fail "typing '$2' did not arrive"; }
say() { type_into chat-input "$1"; "$ADB" shell input keyevent KEYCODE_ENTER; } # the keyboard covers chat-send
hide_keyboard() {
  local ime; ime="$("$ADB" shell dumpsys input_method)"
  if grep -q "mInputShown=true" <<<"$ime"; then "$ADB" shell input keyevent KEYCODE_BACK; sleep 1; fi
}
scroll_up() { "$ADB" shell input swipe 540 900 540 1700 300; sleep 0.5; }
now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }
conversations() { as_app 'cat files/store/conversations/*.jsonl'; }
said() { # said TEXT [tries]: the Agent's reply TEXT is in a Conversation's log (the turn ended)
  for _ in $(seq 1 "${2:-120}"); do grep -q "$1" <<<"$(conversations)" && return 0; sleep 0.5; done
  return 1
}
# The tool results of $1 (app_files, app_sql) as the Conversation logged them: what the Agent saw.
results() { conversations | grep "\"toolName\":\"$1\",\"content\"" || true; }
side_files() { as_app "find $DIR -name \"*-journal\" -o -name \"*-wal\" -o -name \"*-shm\""; }
no_side_files() { [ -z "$(side_files)" ] || fail "SQLite side files left: $(side_files)"; }
file() { as_app "cat $DIR/$1 2>/dev/null"; }
exists() { [ -n "$(as_app "ls $DIR/$1 2>/dev/null")" ]; }

APP_TSX="$(cat <<'TSX'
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
  await files.writeText("tmp/scratch.txt", "x");
  const listed = (await files.list("", { recursive: true })).some((f) => f.path === "tmp/scratch.txt" && f.type === "file");
  const deleted = (await files.delete("tmp", { recursive: true })) && !(await files.exists("tmp"));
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
  const ok = bytes.join(",") === "0,1,2,255" && last.big === BigInt("9007199254740993") && (last.data as Uint8Array).join(",") === "7,8" && atomic === "sqlite" && ghost?.n === 0 && listed && deleted;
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
TSX
)"

# The script: one Codex reply per step, used up in order across the turns. A new process starts it again from
# its first reply, so after the restart only turn 3 is left in it.
script_from() {
  APP="$APP" APP_TSX="$APP_TSX" FROM="$1" node -e '
const app = process.env.APP;
const files = (args) => ({ tool: "app_files", args: { app, ...args } });
const sql = (args) => ({ tool: "app_sql", args: { app, ...args } });
const turns = {
  build: [
    { tool: "create_app", args: { name: "Storage Check", description: "Checks files and SQLite.", icon: { emoji: "🗄️", color: "#0ea5e9" }, capabilities: ["storage"] } },
    { tool: "write_file", args: { app, path: "App.tsx", content: process.env.APP_TSX } },
    { tool: "run_draft", args: { app } },
    { text: "Storage check built." },
  ],
  data: [
    files({ version: "draft", op: "list" }),
    files({ version: "draft", op: "read", path: "runs.txt" }),
    sql({ version: "draft", db: "notes", sql: "SELECT count(*) AS n FROM notes" }),
    files({ version: "stable", op: "write", path: "seed.txt", content: "hello" }),
    sql({ version: "stable", db: "notes", sql: "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, big INTEGER, data BLOB); INSERT INTO notes (body) VALUES (\u0027seeded\u0027)" }),
    files({ version: "draft", op: "delete", path: "blob.bin" }),
    { text: "Data checked." },
  ],
  tweak: [
    { tool: "edit_file", args: { app, path: "App.tsx", edits: [{ oldText: "backgroundColor: \"#ffffff\"", newText: "backgroundColor: \"#f8fafc\"" }] } },
    { tool: "run_draft", args: { app } },
    sql({ version: "stable", db: "notes", sql: "SELECT count(*) AS n FROM notes" }),
    sql({ version: "draft", db: "notes", sql: "SELECT count(*) AS n FROM notes" }),
    { tool: "discard_draft", args: { app } },
    { text: "Tweak discarded." },
  ],
};
const order = ["build", "data", "tweak"];
const steps = order.slice(order.indexOf(process.env.FROM)).flatMap((t) => turns[t]);
process.stdout.write(JSON.stringify({ steps }));
'
}
put_script() { "$ADB" shell "run-as $PKG sh -c 'mkdir -p files/store/test && cat > files/store/test/codex-script.json'" <<<"$(script_from "$1")"; }

echo "→ installing the debug APK on $ANDROID_SERIAL"
"$ADB" install -r "$APK" >/dev/null 2>&1 || { "$ADB" uninstall "$PKG" >/dev/null; "$ADB" install "$APK" >/dev/null; }
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
put_script build
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
wait_for 'resource-id="nav-chats"' || fail "home never showed (scripted Agent not signed in?)"
tap_id nav-chats
wait_for 'resource-id="chat-input"' || fail "the Chats tab has no input"

# 1. The Draft runs on Draft data.
t0=$(now_ms)
say "Build a storage check"
said 'Storage check built' 240 || fail "turn 1 never ended"
t1=$(now_ms)
line="storage ok runs=1 rows=1 seed=none escapes=$ESCAPES"
grep -qF "$line" <<<"$(file logs/draft.log)" || fail "the Draft's console lacks '$line': $(file logs/draft.log | tail -3)"
[ "$(file draft-data/files/runs.txt)" = 1 ] || fail "draft-data/files/runs.txt isn't 1"
exists draft-data/files/logs/run.log || fail "no draft-data/files/logs/run.log"
[ "$(as_app "wc -c < $DIR/draft-data/files/blob.bin" | tr -d ' ')" = 4 ] || fail "draft-data/files/blob.bin isn't 4 bytes"
exists draft-data/files/notes.db || fail "no draft-data/files/notes.db"
exists data/files/runs.txt && fail "the Draft wrote into the Stable data"
no_side_files
echo "✓ run_draft on Draft data: $line; draft-data/files has runs.txt, logs/run.log, blob.bin, notes.db ($((t1 - t0)) ms turn)"

# 2. The Agent's tools.
t0=$(now_ms)
say "Check the data"
said 'Data checked' || fail "turn 2 never ended"
t1=$(now_ms)
listed="$(results app_files | head -1)"
grep -q 'notes.db' <<<"$listed" && grep -q 'runs.txt' <<<"$listed" || fail "app_files list doesn't name notes.db and runs.txt: $listed"
results app_files | sed -n 2p | grep -qF '"text":"1"' || fail "app_files read of runs.txt isn't 1: $(results app_files | sed -n 2p)"
results app_sql | head -1 | grep -qF '\"n\":1' || fail "app_sql didn't count 1 note: $(results app_sql | head -1)"
[ "$(file data/files/seed.txt)" = hello ] || fail "data/files/seed.txt isn't hello"
exists data/files/notes.db || fail "app_sql made no data/files/notes.db"
exists draft-data/files/blob.bin && fail "app_files delete left draft-data/files/blob.bin"
exists data/files/runs.txt && fail "the Draft's runs.txt reached the Stable data"
no_side_files
echo "✓ app_files listed, read and deleted Draft files, seeded Stable data; app_sql counted the Draft's notes and made Stable's database; Draft writes never reached Stable ($((t1 - t0)) ms turn)"

# 3. Keep.
hide_keyboard
for _ in 1 2 3 4 5 6; do shows "resource-id=\"keep-$APP\"" && break; scroll_up; done
tap_id "keep-$APP"
wait_for 'text="Kept"' || fail "Keep did not make it Stable"
sleep 1
exists draft-data && fail "draft-data is still there after Keep"
[ "$(file data/files/seed.txt)" = hello ] || fail "Keep lost data/files/seed.txt"
exists data/files/notes.db || fail "Keep lost data/files/notes.db"
exists data/files/runs.txt && fail "Keep brought the Draft's runs.txt into the Stable data"
echo "✓ Keep: draft-data gone, the seeded data kept"

# 4. The Stable on the real data, then a restart.
tap_id nav-apps
wait_for "resource-id=\"app-$APP\"" || fail "the launcher has no Storage Check"
tap_id "app-$APP"
wait_for "text=\"storage ok runs=1 rows=2 seed=hello escapes=$ESCAPES\"" || fail "the Stable didn't run clean on the seeded data: $(screen | grep -oE 'text="storage[^"]*"')"
"$ADB" shell input keyevent KEYCODE_BACK
wait_for "resource-id=\"app-$APP\"" || fail "Back did not return to the launcher"
"$ADB" shell am force-stop "$PKG"
put_script tweak
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
wait_for 'resource-id="nav-apps"' || fail "home never showed after the restart"
tap_id nav-apps
wait_for "resource-id=\"app-$APP\"" || fail "the launcher has no Storage Check after a restart"
tap_id "app-$APP"
wait_for "text=\"storage ok runs=2 rows=3 seed=hello escapes=$ESCAPES\"" || fail "the data didn't survive the restart: $(screen | grep -oE 'text="storage[^"]*"')"
[ "$(file data/files/runs.txt)" = 2 ] || fail "data/files/runs.txt isn't 2"
echo "✓ the Stable ran on the real data (seed, the Agent's row), and after a force-stop it was all there: runs=2 rows=3"

# 5. No journals.
no_side_files
echo "✓ no -journal, -wal or -shm file anywhere under the app"

# 6. An edit's Draft runs on a copy; app_sql sees both; discard_draft removes the copy.
tap_text "Edit with chat"
wait_for 'resource-id="chat-editing"' || fail "Edit with chat did not open a Conversation about the app"
t0=$(now_ms)
say "Tweak it"
wait_for 'text="(Discard|DISCARD)"' 240 || fail "discard_draft never asked to confirm"
[ "$(file draft-data/files/runs.txt)" = 3 ] || fail "the Draft's run didn't count 3 on its copy: $(file draft-data/files/runs.txt)"
[ "$(file data/files/runs.txt)" = 2 ] || fail "the Draft's run changed the Stable data"
tap_text "(Discard|DISCARD)"
said 'Tweak discarded' || fail "turn 3 never ended"
t1=$(now_ms)
results app_sql | grep -qF '\"n\":3' || fail "app_sql on stable didn't count 3"
results app_sql | grep -qF '\"n\":4' || fail "app_sql on draft didn't count 4"
sleep 1
exists draft-data && fail "draft-data is still there after discard_draft"
[ "$(file data/files/runs.txt)" = 2 ] || fail "discard changed data/files/runs.txt"
no_side_files
echo "✓ the edit's Draft ran on a copy (runs 3 there, 2 in Stable); app_sql counted 3 (stable) and 4 (draft); discard_draft removed the copy ($((t1 - t0)) ms turn)"

# 7. No crash, no ANR.
"$ADB" logcat -d -s AndroidRuntime:E | grep -q 'FATAL EXCEPTION' && fail "the app crashed"
"$ADB" logcat -d | grep -qE 'ANR in dev\.morph0' && fail "ANR"
echo "✓ no crash, no ANR"
echo "✓ e2e-app-storage passed on $ANDROID_SERIAL"
