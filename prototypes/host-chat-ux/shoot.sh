#!/usr/bin/env bash
# PROTOTYPE (issue #9): screenshot every screen of every variant into screens/<variant>-<screen>.png.
#   prototypes/host-chat-ux/shoot.sh            # all
#   prototypes/host-chat-ux/shoot.sh B chat-done  # one
# Needs the app installed (run.sh) on $ANDROID_SERIAL.
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:=$HOME/Library/Android/sdk}"
: "${ANDROID_SERIAL:=emulator-5556}"
ADB="$ANDROID_HOME/platform-tools/adb"
SCREENS=(login home conversations conv-actions chat-streaming chat-done tool-diff model-picker edit-resend signin-again launcher miniapp edit-with-chat draft crash capability-prompt capability-settings settings)
VARIANTS=(A B C)
[ $# -ge 1 ] && VARIANTS=("$1")
[ $# -ge 2 ] && SCREENS=("$2")
mkdir -p screens
"$ADB" -s "$ANDROID_SERIAL" shell input keyevent KEYCODE_ESCAPE >/dev/null 2>&1 || true
for v in "${VARIANTS[@]}"; do
  for s in "${SCREENS[@]}"; do
    "$ADB" -s "$ANDROID_SERIAL" shell am start -n dev.morph0.proto.hostchat/.MainActivity --es variant "$v" --es screen "$s" >/dev/null
    case "$s" in chat-streaming) sleep 2.0 ;; conv-actions|capability-prompt) sleep 2.5 ;; *) sleep 2.0 ;; esac
    out="screens/$v-$s.png"
    "$ADB" -s "$ANDROID_SERIAL" exec-out screencap -p > "$out.full.png"
    # small committed PNGs: 405x900, 128-colour palette
    python3 -c "from PIL import Image; import sys; Image.open(sys.argv[1]).convert('RGB').resize((405,900)).quantize(colors=128, dither=Image.Dither.NONE).save(sys.argv[2], optimize=True)" "$out.full.png" "$out" && rm "$out.full.png"
    echo "  $out"
  done
done
