#!/usr/bin/env bash
# Emulator/device check of C3, the artifact cards, with the real engine (libmorph0_execution.so), the real
# ArtifactProvider and the system's DocumentsUI and chooser, and the scripted Agent (host/scripted-agent.ts),
# no ChatGPT account. In one Conversation:
#   1. execute_python writes /outputs/report.csv (a header and 30 rows) and /outputs/chart.png (a 64×48 PNG
#      built in pure Python: the guest has no zlib). Once the reply is done there is a card for each with its
#      preview (the CSV header as text, the PNG as an image), and workspaces/<conv>/artifacts holds a snapshot
#      and its metadata each, the same bytes as the published outputs.
#   2. Save… on the CSV card opens DocumentsUI (ACTION_CREATE_DOCUMENT); Save there writes a file whose
#      sha256 is the snapshot's, and the card says Saved.
#   3. Share on the PNG card opens the system chooser (ACTION_SEND); adb's shell can't read the content URI
#      (the provider isn't exported: only a grant reaches it).
#   4. A second run rewrites /outputs/report.csv: a new card, and the first snapshot's bytes are unchanged.
#   5. Force-stop and reopen the Conversation from history: the cards and their previews are back.
#   6. Deleting the Conversation removes workspaces/<conv>, its artifacts with it. No ANR or crash.
# Prints the preview and export times from logcat; keeps a screenshot in .cache/e2e-artifacts.png.
#
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-artifacts.sh            build the debug APK, install, check
#   ANDROID_SERIAL=emulator-5554 scripts/e2e-artifacts.sh --no-build  check the debug APK already built
set -euo pipefail
source "$(dirname "$0")/lib.sh"

[ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to the device's adb serial (adb devices)"
export ANDROID_SERIAL
ADB="$ANDROID_HOME/platform-tools/adb"
PKG=dev.morph0
AUTHORITY="$PKG.artifacts"
APK="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"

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
[ "$("$ADB" shell getprop ro.product.cpu.abi | tr -d '\r')" = arm64-v8a ] || die "execute_python ships for arm64-v8a only"

WORK="$(mktemp -d)"
fail() {
  echo "✗ $*" >&2
  mkdir -p "$CACHE"; "$ADB" exec-out screencap -p > "$CACHE/e2e-artifacts-failure.png" 2>/dev/null || true
  "$ADB" logcat -d -s morph0:* nsh:* | tail -30 >&2
  exit 1
}
trap '"$ADB" shell run-as "$PKG" rm -rf files/store/test >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT
as_app() { { "$ADB" shell "run-as $PKG sh -c '$1'" 2>/dev/null || true; } | tr -d '\r'; }
app_sha() { "$ADB" exec-out run-as "$PKG" cat "$1" | sha256; } # app_sha APP_PATH
put() { "$ADB" shell "run-as $PKG sh -c 'cat > $2'" < "$1"; } # put LOCAL_FILE APP_PATH
log() { "$ADB" logcat -d -s "morph0:$1"; }
screen() { "$ADB" exec-out uiautomator dump /dev/tty 2>/dev/null || true; }
centre_of() {
  screen | tr '>' '\n' | grep -E "$1" | head -1 |
    sed -E 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/' | awk '{ print int(($1+$3)/2), int(($2+$4)/2) }'
}
shows() { grep -qE "$1" <<<"$(screen)"; }
wait_for() { # wait_for REGEX [tries]
  for _ in $(seq 1 "${2:-40}"); do shows "$1" && return 0; sleep 0.5; done
  return 1
}
tap_at() { local at; at="$(centre_of "$1" || true)"; [ -n "$at" ] || fail "nothing on screen matches '$1'"; "$ADB" shell input tap $at; }
tap_id() { tap_at "resource-id=\"$1\""; }
long_press_id() { local at; at="$(centre_of "resource-id=\"$1\"" || true)"; [ -n "$at" ] || fail "no node with testID '$1'"; "$ADB" shell input swipe $at $at 900; }
type_into() { tap_id "$1"; "$ADB" shell input text "${2// /%s}"; wait_for "text=\"$2\"" || fail "typing '$2' did not arrive"; }
say() { type_into chat-input "$1"; "$ADB" shell input keyevent KEYCODE_ENTER; }
convlog() { as_app 'cat files/store/conversations/*.jsonl'; }
said() { # said TEXT [tries]: the Agent's reply TEXT is in the Conversation's log (the turn ended)
  for _ in $(seq 1 "${2:-120}"); do grep -q "$1" <<<"$(convlog)" && return 0; sleep 0.5; done
  return 1
}
scroll_up() { "$ADB" shell input swipe 540 900 540 1700 300; sleep 0.5; }
scroll_down() { "$ADB" shell input swipe 540 1700 540 900 300; sleep 0.5; }
find_by_scrolling() { # find_by_scrolling REGEX: scroll up, then down, until it shows
  for _ in 1 2 3 4 5 6; do shows "$1" && return 0; scroll_up; done
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do shows "$1" && return 0; scroll_down; done
  return 1
}
focused() { "$ADB" shell dumpsys window 2>/dev/null | tr -d '\r' | grep -E 'mCurrentFocus' | head -1; }
start_app() {
  "$ADB" shell am start -W -n "$PKG/dev.morph0.shell.MainActivity" >/dev/null
  wait_for 'resource-id="nav-chats"' || fail "home never showed (scripted Agent not signed in?)"
}
# The artifact ids of the Conversation's execute_python results, by name (`<runIndex> <name> <id>` lines).
artifact_ids() {
  convlog | node -e '
    const lines = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    let run = 0;
    for (const e of lines) {
      const m = e.message;
      if (e.type !== "message" || m?.role !== "toolResult" || m.toolName !== "execute_python") continue;
      run++;
      for (const o of m.details?.outputs ?? []) console.log(run, o.name ?? "-", o.artifactId ?? "-", o.mimeType ?? "-");
    }'
}

# The scripts: Python writes the files; the guest has no zlib, so the PNG's IDAT is one stored deflate block.
cat > "$WORK/turn1.py" <<'PY'
import csv, struct, binascii
with open("/outputs/report.csv", "w", newline="") as f:
    w = csv.writer(f)
    w.writerow(["day", "visits", "sales"])
    for d in range(1, 31):
        w.writerow([f"2026-11-{d:02d}", 100 + d * 7, round(d * 3.25, 2)])
W, H = 64, 48
raw = b"".join(b"\x00" + bytes(c for x in range(W) for c in ((x * 4) % 256, (y * 5) % 256, 160)) for y in range(H))
a, b = 1, 0
for c in raw:
    a = (a + c) % 65521
    b = (b + a) % 65521
z = b"\x78\x01" + b"\x01" + struct.pack("<HH", len(raw), len(raw) ^ 0xFFFF) + raw + struct.pack(">I", (b << 16) | a)
def chunk(t, d):
    return struct.pack(">I", len(d)) + t + d + struct.pack(">I", binascii.crc32(t + d) & 0xFFFFFFFF)
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0)) + chunk(b"IDAT", z) + chunk(b"IEND", b"")
open("/outputs/chart.png", "wb").write(png)
print("files-written")
PY
cat > "$WORK/turn2.py" <<'PY'
with open("/outputs/report.csv", "w") as f:
    f.write("week,total\n1,500\n2,640\n")
print("report-rewritten")
PY
node -e '
  const fs = require("fs");
  const [one, two] = process.argv.slice(1).map((p) => fs.readFileSync(p, "utf8"));
  const steps = [
    { tool: "execute_python", args: { code: one } },
    { text: "Wrote the report and the chart." },
    { tool: "execute_python", args: { code: two } },
    { text: "Rewrote the report." },
  ];
  process.stdout.write(JSON.stringify({ steps }));
' "$WORK/turn1.py" "$WORK/turn2.py" > "$WORK/script.json"

echo "→ installing the debug APK on $ANDROID_SERIAL"
"$ADB" install -r "$APK" >/dev/null 2>&1 || { "$ADB" uninstall "$PKG" >/dev/null; "$ADB" install "$APK" >/dev/null; }
"$ADB" shell am force-stop "$PKG"
"$ADB" shell pm clear "$PKG" >/dev/null
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS
"$ADB" shell run-as "$PKG" mkdir -p files/store/test
put "$WORK/script.json" files/store/test/codex-script.json
"$ADB" shell rm -f /sdcard/Download/report*.csv >/dev/null 2>&1 || true
"$ADB" logcat -c
start_app
tap_id nav-chats
wait_for 'resource-id="chat-input"' || fail "the Chats tab has no input"

# 1. Outputs become cards, with previews; the snapshots are the published bytes.
say "Make a report and a chart"
said 'Wrote the report and the chart' 240 || fail "turn 1 never ended"
conv="$(as_app 'ls files/store/conversations' | sed -n 's/\.jsonl$//p' | head -1)"
[ -n "$conv" ] || fail "no Conversation on disk"
artifact_ids > "$WORK/ids"
csv1="$(awk '$1 == 1 && $2 == "report.csv" { print $3 }' "$WORK/ids")"
png="$(awk '$1 == 1 && $2 == "chart.png" { print $3 }' "$WORK/ids")"
[[ "$csv1" == art-* && "$png" == art-* ]] || fail "the result has no artifact ids: $(cat "$WORK/ids")"
grep -q "report.csv $csv1 text/csv" "$WORK/ids" || fail "report.csv isn't text/csv"
grep -q "chart.png $png image/png" "$WORK/ids" || fail "chart.png isn't image/png (its bytes failed the PNG check?)"
for id in "$csv1" "$png"; do
  find_by_scrolling "resource-id=\"artifact-card-$id\"" || fail "no card for $id"
done
wait_for "resource-id=\"artifact-preview-$csv1\"" 20 || fail "the CSV card has no preview"
shows 'text="day · visits · sales"' || fail "the CSV preview doesn't show the header"
find_by_scrolling "resource-id=\"artifact-preview-$png\"" || fail "the PNG card has no image preview"
shows 'text="text/csv · [^"]*"' || shows 'text="image/png · [^"]*"' || fail "no card shows its type and size"
dir="files/workspaces/$conv"
for pair in "report.csv $csv1" "chart.png $png"; do
  set -- $pair
  [ "$(app_sha "$dir/artifacts/$2")" = "$(app_sha "$dir/outputs/$1")" ] || fail "$1's snapshot isn't its published bytes"
  as_app "cat $dir/artifacts/$2.json" | grep -q "\"sha256\":\"$(app_sha "$dir/outputs/$1")\"" || fail "$1's metadata has the wrong sha256"
done
csv1_sha="$(app_sha "$dir/artifacts/$csv1")"
how="copied"; [ "$(as_app "stat -c %h $dir/artifacts/$csv1")" -gt 1 ] && how="hard-linked"
echo "✓ turn 1: cards for report.csv ($csv1) and chart.png ($png) with previews; snapshots = outputs ($how)"

# 2. Save… → DocumentsUI → Save; the saved file is the snapshot's bytes.
find_by_scrolling "resource-id=\"artifact-export-$csv1\"" || fail "no Save… on the CSV card"
tap_id "artifact-export-$csv1"
for _ in $(seq 1 30); do focused | grep -qi documentsui && break; sleep 0.5; done
focused | grep -qi documentsui || fail "Save… didn't open DocumentsUI ($(focused))"
sleep 1
wait_for 'resource-id="android:id/button1"|text="(Save|SAVE)"' 20 || fail "DocumentsUI shows no Save button"
tap_at 'resource-id="android:id/button1"|text="(Save|SAVE)"'
wait_for "resource-id=\"artifact-note-$csv1\"" 40 || fail "the card never said how the save went (focus: $(focused))"
shows 'text="Saved"' || fail "the save didn't succeed: $(screen | tr '>' '\n' | grep "artifact-note-$csv1" | head -1)"
saved="$("$ADB" shell "ls -t /sdcard/Download/report*.csv 2>/dev/null || find /sdcard -name 'report*.csv' 2>/dev/null" | tr -d '\r' | grep -m1 'report' || true)"
[ -n "$saved" ] || fail "no saved report*.csv on shared storage"
[ "$("$ADB" exec-out cat "$saved" | sha256)" = "$csv1_sha" ] || fail "the saved $saved isn't the snapshot's bytes"
echo "✓ Save… opened DocumentsUI; the saved $saved matches the snapshot's sha256"
"$ADB" logcat -d | grep -qE "START.*act=android.intent.action.VIEW.*$AUTHORITY" && fail "an artifact was opened with ACTION_VIEW"

# 3. Share → the chooser; the shell can't read the URI.
find_by_scrolling "resource-id=\"artifact-share-$png\"" || fail "no Share on the PNG card"
tap_id "artifact-share-$png"
for _ in $(seq 1 30); do focused | grep -qiE 'chooser|intentresolver|resolver' && break; sleep 0.5; done
focused | grep -qiE 'chooser|intentresolver|resolver' || fail "Share didn't open the chooser ($(focused))"
echo "✓ Share opened the system chooser ($(focused | sed -E 's/.* ([^ ]+)\}$/\1/'))"
"$ADB" shell input keyevent KEYCODE_BACK; sleep 1
focused | grep -q "$PKG" || { "$ADB" shell input keyevent KEYCODE_BACK; sleep 1; }
for uri in "content://$AUTHORITY/$conv/$png/chart.png" "content://$AUTHORITY/$conv/$csv1/report.csv"; do
  out="$("$ADB" shell content read --uri "$uri" 2>&1 | head -c 400 | tr -d '\r' || true)"
  [ "$(printf '%s' "$out" | head -c 4)" = "$(printf '\x89PNG')" ] && fail "the shell read $uri"
  grep -q 'day,visits' <<<"$out" && fail "the shell read $uri"
  grep -q 'Permission Denial' <<<"$out" || fail "reading $uri from the shell gave no denial: $out"
done
echo "✓ adb shell content read of the share URIs is denied ($(grep -o 'Permission Denial[^(]*' <<<"$out" | head -1))"

# 4. A later run rewrites report.csv: a new card; the first snapshot keeps its bytes.
say "Rewrite the report"
said 'Rewrote the report' 240 || fail "turn 2 never ended"
artifact_ids > "$WORK/ids"
csv2="$(awk '$1 == 2 && $2 == "report.csv" { print $3 }' "$WORK/ids")"
[[ "$csv2" == art-* && "$csv2" != "$csv1" ]] || fail "the rewrite has no new artifact: $(cat "$WORK/ids")"
find_by_scrolling "resource-id=\"artifact-card-$csv2\"" || fail "no card for the rewritten report"
[ "$(app_sha "$dir/artifacts/$csv1")" = "$csv1_sha" ] || fail "the first report's snapshot changed"
[ "$(app_sha "$dir/outputs/report.csv")" != "$csv1_sha" ] || fail "/outputs/report.csv wasn't rewritten"
[ "$(app_sha "$dir/artifacts/$csv2")" = "$(app_sha "$dir/outputs/report.csv")" ] || fail "the new snapshot isn't the rewritten output"
echo "✓ turn 2: a new card ($csv2); the first report's snapshot is unchanged"

# 5. Force-stop and reopen: the cards and previews are back.
"$ADB" shell am force-stop "$PKG"
start_app
tap_id nav-chats
tap_id history
wait_for "resource-id=\"conversation-$conv\"" || fail "the drawer does not list the Conversation"
tap_id "conversation-$conv"
for id in "$csv2" "$png" "$csv1"; do
  find_by_scrolling "resource-id=\"artifact-card-$id\"" || fail "after reopening, no card for $id"
  wait_for "resource-id=\"artifact-preview-$id\"" 20 || fail "after reopening, no preview for $id"
done
shows 'text="day · visits · sales"' || find_by_scrolling 'text="day · visits · sales"' || fail "the first report's card no longer shows its old header"
find_by_scrolling "resource-id=\"artifact-preview-$png\"" || true
"$ADB" shell input swipe 540 1100 540 1400 300; sleep 1
mkdir -p "$CACHE"; "$ADB" exec-out screencap -p > "$CACHE/e2e-artifacts.png"
echo "✓ after force-stop and reopening, the cards and previews are back (screenshot: $CACHE/e2e-artifacts.png)"
"$ADB" logcat -d | grep -qE 'ANR in dev\.morph0' && fail "ANR"
"$ADB" logcat -d -s AndroidRuntime:E | grep -q 'FATAL EXCEPTION' && fail "the app crashed"

# 6. Deleting the Conversation removes its artifacts.
[ -n "$(as_app "ls $dir/artifacts")" ] || fail "no artifacts before the delete"
tap_id history
wait_for "resource-id=\"conversation-$conv\"" || fail "the drawer does not list the Conversation"
long_press_id "conversation-$conv"
wait_for 'text="(Delete|DELETE)"' 10 || fail "no Delete in the Conversation's actions"
tap_at 'text="(Delete|DELETE)"'
sleep 1
wait_for 'text="(Delete|DELETE)"' 10 || fail "no delete confirmation"
tap_at 'text="(Delete|DELETE)"'
for _ in $(seq 1 20); do [ -z "$(as_app "ls -d $dir 2>/dev/null")" ] && break; sleep 0.5; done
[ -z "$(as_app "ls -d $dir 2>/dev/null")" ] || fail "workspaces/$conv is still there after the delete"
echo "✓ deleting the Conversation removed workspaces/$conv (artifacts included)"
"$ADB" logcat -d | grep -qE 'ANR in dev\.morph0' && fail "ANR"
"$ADB" logcat -d -s AndroidRuntime:E | grep -q 'FATAL EXCEPTION' && fail "the app crashed"

echo "→ times (Kotlin, from logcat)"
log I | grep -E 'perf artifact' | sed 's/^.*perf/    perf/'
echo "✓ e2e-artifacts passed on $ANDROID_SERIAL"
