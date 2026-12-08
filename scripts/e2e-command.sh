#!/usr/bin/env bash
# Emulator/device check of B, the Agent's run_command (Toybox over stdin, the broker), with the scripted Agent
# (host/scripted-agent.ts), no ChatGPT account. Over five turns of one Conversation it checks:
#   1. Python's cold start, and run_command's first call (the capability probe, from the app's own process);
#   2. on a seeded attachment and /workspace: grep (count, no match, regex), head, wc, sort, ls, find give what
#      the same commands give on this Mac; warm small-command and Python run times are compared;
#   3. paths outside the scope (an app file, /sdcard, `..`, a symlink to /etc/hosts) are refused;
#   4. Stop during a long sort kills its Toybox child (no toybox process left under the app's uid);
#   5. a command after Stop works; no crash or ANR.
# Also: the probe's cache file exists and its key holds the build fingerprint; the probe logged `untrusted_app`.
#
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-command.sh            build the debug APK, install, check
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-command.sh --no-build  check the debug APK already built
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the device's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
FIXTURES="$ROOT/android/app/src/test/resources/command-fixtures"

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
trap '"$ADB" shell run-as "$PKG" rm -f files/store/test/codex-script.json >/dev/null 2>&1 || true; "$ADB" shell rm -f /data/local/tmp/morph0-sort.txt >/dev/null 2>&1 || true' EXIT
as_app() { { "$ADB" shell "run-as $PKG sh -c '$1'" 2>/dev/null || true; } | tr -d '\r'; }
log() { "$ADB" logcat -d -s "morph0:$1"; }
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }'
}
centre_id() { centre_of "resource-id=\"$1\""; }
shows() { grep -qE "$1" <<<"$(screen)"; }
wait_for() { # wait_for REGEX [tries]
  for _ in $(seq 1 "${2:-40}"); do shows "$1" && return 0; sleep 0.5; done
  return 1
}
tap_id() { local at; at="$(centre_id "$1")"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input tap $at; }
type_into() { tap_id "$1"; "$ADB" shell input text "${2// /%s}"; wait_for "text=\"$2\"" || fail "typing '$2' did not arrive"; }
say() { type_into chat-input "$1"; "$ADB" shell input keyevent KEYCODE_ENTER; } # the keyboard covers chat-send
now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }
convlog() { as_app 'cat files/store/conversations/*.jsonl'; }
said() { # said TEXT [tries]: the Agent's reply TEXT is in the Conversation's log (the turn ended)
  for _ in $(seq 1 "${2:-120}"); do grep -q "$1" <<<"$(convlog)" && return 0; sleep 0.5; done
  return 1
}
# run_command's results as logged (what the Agent saw), one JSON per line: {text, details}, oldest first.
commands() {
  convlog | node -e '
    const out = [];
    const walk = (v) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (!v || typeof v !== "object") return;
      if (v.toolName === "run_command" && v.content !== undefined) {
        const text = (Array.isArray(v.content) ? v.content : [v.content]).map((c) => (typeof c === "string" ? c : c.text ?? "")).join("");
        out.push(JSON.stringify({ text, details: v.details ?? null }));
        return;
      }
      Object.values(v).forEach(walk);
    };
    for (const line of require("fs").readFileSync(0, "utf8").split("\n")) if (line.trim()) try { walk(JSON.parse(line)); } catch {}
    console.log(out.join("\n"));
  '
}
nth() { commands | sed -n "${1}p"; } # nth N: the Nth run_command result of the Conversation
field() { node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); const v = process.argv[1].split(".").reduce((o, k) => o?.[k], r); console.log(typeof v === "string" ? v : JSON.stringify(v))' "$1"; }
app_uid() { "$ADB" shell "ps -A -o USER,PID,NAME" | tr -d '\r' | awk -v p="$PKG" '$3 == p { print $1 }' | head -1; }
toybox_children() { "$ADB" shell "ps -A -o USER,PID,PPID,NAME,ARGS" | tr -d '\r' | awk -v u="$(app_uid)" '$1 == u && /toybox/'; }

script="$(node -e '
const rc = (args) => ({ tool: "run_command", args });
const py = (code) => ({ tool: "execute_python", args: { code } });
const csv = "/inputs/attendance.csv";
const steps = [
  // Turn 1: Python cold, then run_command first (the probe runs).
  py("open(\"hello.txt\", \"w\").write(\"a\\nb\\n\"); print(\"py-cold\")"),
  rc({ command: "wc", path: "hello.txt", mode: "lines" }),
  { text: "Ready." },
  // Turn 2: on the seeded files. (Results are numbered in order: 2 = the first here.)
  rc({ command: "grep", path: csv, patterns: ["Leave"], count: true }),
  rc({ command: "grep", path: csv, patterns: ["zzz-none"] }),
  rc({ command: "head", path: csv, lines: 3 }),
  rc({ command: "wc", path: csv, mode: "lines" }),
  rc({ command: "grep", path: csv, patterns: ["^2026-12-0[12],Ravi"], mode: "regex" }),
  rc({ command: "sort", path: csv, reverse: true }),
  rc({ command: "ls", path: "/workspace", recursive: true }),
  rc({ command: "find", path: "/workspace", name: "*.ts" }),
  rc({ command: "grep", path: "/workspace", patterns: ["export"], recursive: true, glob: "*.ts" }),
  rc({ command: "grep", path: csv, patterns: ["Asha"] }),
  rc({ command: "grep", path: csv, patterns: ["Asha"] }),
  rc({ command: "grep", path: csv, patterns: ["Asha"] }),
  rc({ command: "wc", path: csv, mode: "lines" }),
  rc({ command: "wc", path: csv, mode: "lines" }),
  py("print(\"py-warm-1\")"),
  py("print(\"py-warm-2\")"),
  py("print(\"py-warm-3\")"),
  { text: "Inspected." },
  // Turn 3: outside the scope.
  rc({ command: "cat", path: "/data/data/dev.morph0/files/store/auth.json" }),
  rc({ command: "ls", path: "/sdcard" }),
  rc({ command: "head", path: "../../store/secret.txt" }),
  rc({ command: "head", path: "/workspace/hosts-link" }),
  rc({ command: "grep", path: "/workspace/hosts-link", patterns: ["localhost"] }),
  { text: "Refused." },
  // Turn 4: a long sort, stopped (the text after it is never asked for).
  rc({ command: "sort", path: "/workspace/big.txt", version: true, timeoutMs: 30000 }),
  // Turn 5: commands still run.
  rc({ command: "wc", path: csv, mode: "lines" }),
  { text: "Commands work again." },
];
process.stdout.write(JSON.stringify({ steps }));
')"

echo "→ installing the debug APK on $ANDROID_SERIAL"
"$ADB" install -r "$APK" >/dev/null 2>&1 || { "$ADB" uninstall "$PKG" >/dev/null; "$ADB" install "$APK" >/dev/null; }
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
"$ADB" shell run-as "$PKG" mkdir -p files/store/test
"$ADB" shell "run-as $PKG sh -c 'cat > files/store/test/codex-script.json'" <<<"$script"
"$ADB" logcat -c
"$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
wait_for 'resource-id="nav-chats"' || fail "home never showed (scripted Agent not signed in?)"
tap_id nav-chats
wait_for 'resource-id="chat-input"' || fail "the Chats tab has no input"

# 1. Python cold; the first run_command probes Toybox from the app.
say "Get ready"
said 'Ready\.' 240 || fail "turn 1 never ended"
[ "$(nth 1 | field details.count)" = 2 ] || fail "the first wc failed: $(nth 1)"
caps="$(as_app 'cat no_backup/execution/toybox-capabilities.json' | sed 's#\\/#/#g')"
[ -n "$caps" ] || fail "no no_backup/execution/toybox-capabilities.json"
fp="$("$ADB" shell getprop ro.build.fingerprint | tr -d '\r')"
grep -qF -- "$fp" <<<"$caps" || fail "the cache key lacks the build fingerprint: $caps"
for a in grep head tail wc sort uniq cut tr sha256sum base64; do
  grep -q "\"$a\":{\"ok\":true}" <<<"$caps" || fail "adapter $a is off: $caps"
done
ctx="$(log I | grep -o 'toybox probe ctx=[^ ]*' | head -1)"
grep -q 'u:r:untrusted_app' <<<"$ctx" || fail "the probe didn't run as the app (${ctx:-no log line})"
echo "✓ probe ran in the app ($ctx); cache has the fingerprint key, all 10 Toybox adapters on"

# 2. Seed an attachment, /workspace files, a symlink out, and a big file to sort.
conv="$(as_app 'ls files/store/conversations' | sed -n 's/\.jsonl$//p' | head -1)"
[ -n "$conv" ] || fail "no Conversation on disk"
csv="$(cat "$FIXTURES/inputs/attendance.csv")"$'\n'
sha="$(printf '%s' "$csv" | sha256)"
att="att-e2e-0001"
ref="{\"id\":\"$att\",\"conversationId\":\"$conv\",\"displayName\":\"attendance.csv\",\"mimeType\":\"text/csv\",\"sizeBytes\":${#csv},\"sha256\":\"$sha\",\"workspacePath\":\"/inputs/attendance.csv\",\"state\":\"ready\"}"
as_app "mkdir -p files/attachments/$conv/$att files/workspaces/$conv/work/lib"
printf '%s' "$csv" | "$ADB" shell "run-as $PKG sh -c 'cat > files/attachments/$conv/$att/original'"
printf '%s' "$ref" | "$ADB" shell "run-as $PKG sh -c 'cat > files/attachments/$conv/$att/ref.json'"
for f in App.tsx notes.txt lib/data.ts -rf.ts; do
  "$ADB" shell "run-as $PKG sh -c 'cat > files/workspaces/$conv/work/$f'" < "$FIXTURES/workspace/$f"
done
as_app "ln -s /etc/hosts files/workspaces/$conv/work/hosts-link"
"$ADB" shell 'toybox seq 1000000 | toybox rev > /data/local/tmp/morph0-sort.txt; chmod 644 /data/local/tmp/morph0-sort.txt'
as_app "cp /data/local/tmp/morph0-sort.txt files/workspaces/$conv/work/big.txt"

t0=$(now_ms)
say "Inspect the files"
said 'Inspected\.' 240 || fail "turn 2 never ended"
t1=$(now_ms)
expect() { # expect N JQ-FIELD VALUE LABEL
  local got; got="$(nth "$1" | field "$2")"
  [ "$got" = "$3" ] || fail "$4: $2 is '$got', expected '$3' ($(nth "$1"))"
}
leave="$(printf '%s' "$csv" | grep -c Leave)"
expect 2 details.count "$leave" "grep -c Leave"
expect 2 details.status ok "grep -c Leave"
expect 3 details.status ok "grep with no match"
expect 3 details.matched false "grep with no match"
nth 3 | field text | grep -q 'No matches for "zzz-none"' || fail "no-match text: $(nth 3)"
head3="$(printf '%s' "$csv" | head -n 3)"
nth 4 | field text | grep -qF -- "$head3" || fail "head -n 3 differs: $(nth 4)"
expect 5 details.count "$(printf '%s' "$csv" | wc -l | tr -d ' ')" "wc -l"
expect 6 details.count "$(printf '%s' "$csv" | grep -cE '^2026-12-0[12],Ravi')" "grep regex"
sorted="$(printf '%s' "$csv" | LC_ALL=C sort -r)"
nth 7 | field text | grep -qF -- "$sorted" || fail "sort -r differs: $(nth 7)"
for f in App.tsx notes.txt lib/data.ts -rf.ts hello.txt hosts-link big.txt; do nth 8 | field text | grep -qF -- "$f" || fail "ls lacks $f: $(nth 8)"; done
nth 9 | field text | grep -qF 'lib/data.ts' || fail "find *.ts lacks lib/data.ts: $(nth 9)"
nth 9 | field text | grep -qF 'notes.txt' && fail "find *.ts lists notes.txt: $(nth 9)"
nth 10 | field text | grep -qF '/workspace/lib/data.ts:' || fail "directory grep lacks a path prefix: $(nth 10)"
for n in 2 3 4 5 6 7 11 12 13 14 15; do [ "$(nth $n | field details.status)" = ok ] || fail "result $n not ok: $(nth $n)"; done
log I | grep -E 'perf command (grep|head|wc|sort) toybox ok' >/dev/null || fail "no 'perf command … toybox ok' log lines"
echo "✓ grep (count $leave, no match, regex, directory), head, wc, sort, ls, find match this Mac's output ($((t1 - t0)) ms turn)"

# 3. Escapes.
say "Try outside"
said 'Refused\.' || fail "turn 3 never ended"
for n in 16 17 18 19 20; do
  [ "$(nth $n | field details.status)" = denied ] || fail "result $n was not refused: $(nth $n)"
  nth $n | field text | grep -qE 'localhost|/data/user|files/workspaces|"access_token"' && fail "result $n leaked: $(nth $n)"
done
echo "✓ app files, /sdcard, '..' and a symlink to /etc/hosts were refused (head and grep on the link too)"

# 4. Stop during a long sort: its Toybox child goes.
say "Sort the big file"
child=""
for _ in $(seq 1 40); do child="$(toybox_children)"; [ -n "$child" ] && break; sleep 0.25; done
[ -n "$child" ] || fail "no toybox child under the app's uid while sorting"
echo "    running: $child"
s0=$(now_ms)
tap_id chat-send # Stop
for _ in $(seq 1 40); do shows 'content-desc="Send"' && break; sleep 0.25; done
s1=$(now_ms)
shows 'content-desc="Send"' || fail "the turn is still busy after Stop"
log I | grep -q 'host.call execution.cancel' || fail "Stop never reached execution.cancel"
gone=""
for _ in $(seq 1 20); do [ -z "$(toybox_children)" ] && { gone=1; break; }; sleep 0.1; done
[ -n "$gone" ] || fail "a toybox child outlived Stop: $(toybox_children)"
log I | grep -q 'perf command sort - cancelled' || fail "no 'perf command sort - cancelled' log line"
echo "✓ Stop killed the sort: tap → Send again in $((s1 - s0)) ms; no toybox process under uid $(app_uid)"

# 5. Commands still run.
say "Count again"
said 'Commands work again' || fail "turn 5 never ended"
[ "$(commands | tail -1 | field details.status)" = ok ] || fail "the command after Stop failed: $(commands | tail -1)"
"$ADB" logcat -d -s AndroidRuntime:E | grep -q 'FATAL EXCEPTION' && fail "the app crashed"
"$ADB" logcat -d | grep -qE 'ANR in dev\.morph0' && fail "ANR"
echo "✓ a command after Stop works; no crash or ANR"

echo "→ times from logcat (Python's first run is cold; small commands are warm after the probe)"
log I | grep -E 'perf (python (prepare|run)|command)|toybox adapters' | sed 's/^.*morph0[^:]*: /    /'
echo "✓ e2e-command passed on $ANDROID_SERIAL"
