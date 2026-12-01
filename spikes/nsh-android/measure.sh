#!/usr/bin/env bash
# Runs one measured pass on the connected device/emulator. Usage: ./measure.sh [nsh|baseline] [out-dir]
# nsh: MainActivity (two NshViews, compile + swap, streaming); baseline: BaselineActivity (plain TextViews).
set -euo pipefail
cd "$(dirname "$0")"
mode=${1:-nsh}
out=${2:-out/$mode}
mkdir -p "$out"
pkg=dev.morph0.spike
act=$([ "$mode" = baseline ] && echo .BaselineActivity || echo .MainActivity)
done_tag=$([ "$mode" = baseline ] && echo BASELINE_DONE || echo STREAM_DONE)

adb install -r android/app/build/outputs/apk/release/app-release.apk >/dev/null
adb shell am force-stop $pkg
adb logcat -c
adb shell am start -W -n $pkg/$act | grep -E "TotalTime" | tee "$out/start.txt"
sleep 4
adb shell dumpsys gfxinfo $pkg reset >/dev/null # streaming starts at 8 s
until adb logcat -d -s morph0 | grep -q $done_tag; do sleep 1; done
adb shell dumpsys gfxinfo $pkg | sed -n '/Total frames/,/Frame deadline missed (legacy)/p' | tee "$out/gfxinfo.txt"
adb shell dumpsys meminfo $pkg | grep -E "TOTAL PSS" | tee "$out/meminfo.txt"
adb logcat -d -s morph0 nsh > "$out/logcat.txt"
adb exec-out screencap -p > "$out/screen.png"
grep -E "COMPILE|LOADED|HOST_CALL|STREAM_DONE|BASELINE_DONE" "$out/logcat.txt" | cut -c33- || true
for k in commit turn; do # NshView trace lines: "nsh::perf: commit: N ops, Xµs ..."
  grep "perf: $k:" "$out/logcat.txt" | sed -E "s/.*$k: ([0-9]+ ops, )?([0-9]+)µs.*/\2/" | sort -n |
    awk -v k=$k 'NR{a[NR]=$1} END{if(NR) printf "%s n=%d p50=%dus p95=%dus p99=%dus max=%dus\n",k,NR,a[int(NR*.5)],a[int(NR*.95)],a[int(NR*.99)],a[NR]}'
done
