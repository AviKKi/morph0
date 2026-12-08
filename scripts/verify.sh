#!/usr/bin/env bash
# The coarse verification tiers (Morph0_Harness_Expansion_Spec.md §8.3; plan-D §4), behind
# `pnpm verify:<tier>`. Each tier tees its log to .cache/verify/<tier>/ and writes result.json there.
#
#   scripts/verify.sh fast       types and unit tests, the headless NSH tests and the scripted SSE turns
#   scripts/verify.sh runtime    cargo tests (compiler, execution: the real CPython WASI engine), licence
#                                check, JVM tests (command policy, workspaces, artifacts, contracts)
#   scripts/verify.sh android    scripts/verify-android.sh: one debug build, the four harness e2e scripts
#                                on ANDROID_SERIAL (or the only device), and the benchmark
#   scripts/verify.sh size       release APK: size by component against docs/agents/harness/size-baseline.json
#                                (spec §9 budget), 16 KB alignment, and scripts/check-release.sh
#   scripts/verify.sh provider   the live Codex smokes; refuses unless MORPH0_LIVE=1
#   scripts/verify.sh harness    fast → runtime → android → size, stopping at the first failure (then provider
#                                with MORPH0_LIVE=1); writes .cache/verify/summary.json
set -euo pipefail
source "$(dirname "$0")/lib.sh"

OUT="$CACHE/verify"
tier="${1:-}"
shift || true

now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }

fast() {
  (cd "$ROOT" && pnpm -r typecheck && pnpm -r test)
}

runtime() {
  "$ROOT/scripts/build-compiler.sh" --test
  "$ROOT/scripts/build-execution.sh" --test
  python3 "$ROOT/scripts/licenses-execution.py" --check
  "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
  [ -f "$ROOT/android/local.properties" ] || echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
  (cd "$ROOT/android" && ./gradlew --console=plain :app:testDebugUnitTest :runtime:testDebugUnitTest :contracts:test)
}

android() {
  "$ROOT/scripts/verify-android.sh" "$@"
}

size() {
  local apk="$ROOT/android/app/build/outputs/apk/release/app-release.apk"
  if [ "${1:-}" != "--no-build" ]; then
    "$ROOT/scripts/fetch-nsh-aar.sh" >/dev/null
    "$ROOT/scripts/build-compiler.sh" >/dev/null
    "$ROOT/scripts/build-execution.sh" >/dev/null
    [ -f "$ROOT/android/local.properties" ] || echo "sdk.dir=$ANDROID_HOME" > "$ROOT/android/local.properties"
    (cd "$ROOT/android" && ./gradlew --console=plain -q :app:assembleRelease)
  fi
  python3 "$ROOT/scripts/apk-size.py" "$apk" --baseline "$ROOT/docs/agents/harness/size-baseline.json" \
    --json "$OUT/size/size.json" --markdown "$OUT/size/size.md"
  "$ROOT/scripts/check-release.sh" "$apk"
}

provider() {
  [ "${MORPH0_LIVE:-}" = 1 ] || die "verify:provider calls chatgpt.com with your Pi CLI login: set MORPH0_LIVE=1 to run it"
  [ -n "${ANDROID_SERIAL:-}" ] || die "set ANDROID_SERIAL to an adb serial"
  "$ROOT/packages/turn-runner/live/run.sh"
  "$ROOT/packages/turn-runner/live/run.sh" --vision
  echo "Record the vision smoke's LIVE_RESULT in packages/turn-runner/src/models.ts (CODEX_IMAGE_SUPPORT) and docs/adr/0004." >&2
}

# run TIER [ARGS…]: runs one tier, tees its log, writes result.json; returns its status.
run() {
  local t="$1"; shift
  local dir="$OUT/$t" start status
  mkdir -p "$dir"
  start=$(now_ms)
  set +e
  # A fresh process, so set -e holds inside the tier even when run is called from an `||`.
  "$0" __body "$t" "$@" 2>&1 | tee "$dir/log.txt"
  status=${PIPESTATUS[0]}
  set -e
  printf '{"tier":"%s","ok":%s,"exitCode":%d,"durationMs":%d,"commit":"%s","finishedAt":"%s"}\n' \
    "$t" "$([ "$status" = 0 ] && echo true || echo false)" "$status" "$(( $(now_ms) - start ))" \
    "$(git -C "$ROOT" rev-parse --short HEAD)$(git -C "$ROOT" diff --quiet HEAD || echo +dirty)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$dir/result.json"
  echo "verify:$t $([ "$status" = 0 ] && echo passed || echo FAILED) in $(( ($(now_ms) - start) / 1000 )) s (log: ${dir#$ROOT/}/log.txt)" >&2
  return "$status"
}

harness() {
  local t status=0 tiers=(fast runtime android size)
  [ "${MORPH0_LIVE:-}" = 1 ] && tiers+=(provider)
  rm -f "$OUT"/*/result.json
  for t in "${tiers[@]}"; do
    run "$t" || { status=1; break; }
  done
  python3 - "$OUT" "${tiers[@]}" <<'EOF'
import json, os, sys
out, tiers = sys.argv[1], sys.argv[2:]
rows = []
for t in tiers:
    p = os.path.join(out, t, "result.json")
    rows.append(json.load(open(p)) if os.path.exists(p) else {"tier": t, "ok": None, "durationMs": None})
json.dump({"tiers": rows}, open(os.path.join(out, "summary.json"), "w"), indent=2)
print(f"{'tier':10} {'result':8} {'seconds':>8}")
for r in rows:
    res = "skipped" if r["ok"] is None else ("pass" if r["ok"] else "FAIL")
    secs = "" if r["durationMs"] is None else f"{r['durationMs'] / 1000:.0f}"
    print(f"{r['tier']:10} {res:8} {secs:>8}")
EOF
  return "$status"
}

case "$tier" in
  __body) "$@" ;;
  fast | runtime | android | size | provider) run "$tier" "$@" ;;
  harness) harness ;;
  *) die "usage: scripts/verify.sh fast|runtime|android|size|provider|harness" ;;
esac
