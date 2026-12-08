#!/usr/bin/env bash
# Checks a release APK carries no debug entry points (Morph0_Harness_Expansion_Spec.md §8.2, §8.3;
# plan-D §7). Fails when:
#   - the APK is debuggable (aapt2 dump badging: application-debuggable)
#   - the manifest has an intent-filter <data android:scheme>, an activity other than MainActivity,
#     or an exported provider, service or receiver
#   - assets/host/ holds anything but the Host bundle, or any asset path names a fixture or test/
# Warns, without failing, when debug-only strings are still in dex or the Host bundle (they are
# gated at run time: BuildConfig.DEBUG in Kotlin, host.ping's `debug` in the Host).
#
#   scripts/check-release.sh [APK]   default: android/app/build/outputs/apk/release/app-release.apk
set -euo pipefail
source "$(dirname "$0")/lib.sh"

apk="${1:-$ROOT/android/app/build/outputs/apk/release/app-release.apk}"
[ -f "$apk" ] || die "no APK at $apk (build it: cd android && ./gradlew :app:assembleRelease)"
aapt2=$(ls -d "$ANDROID_HOME"/build-tools/*/ 2>/dev/null | sort -V | tail -1)aapt2
[ -x "$aapt2" ] || die "aapt2 not found under $ANDROID_HOME/build-tools"

fail=0
bad() { echo "FAIL: $*" >&2; fail=1; }
warn() { echo "warning: $*" >&2; [ -n "${GITHUB_ACTIONS:-}" ] && echo "::warning::$*"; return 0; }

# Captured first: `cmd | grep -q` under pipefail fails when grep exits early.
badging=$("$aapt2" dump badging "$apk" 2>/dev/null || true)
if grep -q "^application-debuggable" <<< "$badging"; then
  bad "the APK is debuggable"
fi

"$aapt2" dump xmltree --file AndroidManifest.xml "$apk" > "${TMPDIR:-/tmp}/morph0-manifest.$$.txt"
problems=$(python3 - "${TMPDIR:-/tmp}/morph0-manifest.$$.txt" <<'EOF'
import re, sys
lines = open(sys.argv[1]).read().splitlines()
# aapt2's xmltree: "E: name (line=…)" opens an element, "A: …:attr(0x…)=value" is its attribute;
# nesting is by indentation.
stack, elements = [], []
for line in lines:
    m = re.match(r"^(\s*)E: (\S+)", line)
    if m:
        depth = len(m.group(1))
        while stack and stack[-1]["depth"] >= depth:
            stack.pop()
        el = {"depth": depth, "tag": m.group(2), "attrs": {}, "path": [s["tag"] for s in stack]}
        stack.append(el)
        elements.append(el)
        continue
    m = re.match(r"^\s*A: (?:\S*:)?([A-Za-z]+)\(0x[0-9a-f]+\)=(.*)$", line)
    if m and stack:
        stack[-1]["attrs"][m.group(1)] = m.group(2)
for el in elements:
    name = el["attrs"].get("name", "")
    if el["tag"] == "data" and "scheme" in el["attrs"]:
        print(f"<data android:scheme={el['attrs']['scheme']}> under {'/'.join(el['path'])}")
    if el["tag"] in ("activity", "activity-alias") and '"dev.morph0.shell.MainActivity"' not in name:
        print(f"unexpected {el['tag']} {name}")
    if el["tag"] in ("provider", "service", "receiver") and el["attrs"].get("exported", "").startswith("true"):
        print(f"exported {el['tag']} {name}")
EOF
)
rm -f "${TMPDIR:-/tmp}/morph0-manifest.$$.txt"
if [ -n "$problems" ]; then
  while IFS= read -r p; do bad "manifest: $p"; done <<< "$problems"
fi

assets=$(unzip -Z1 "$apk" | grep '^assets/' || true)
extra_host=$(grep '^assets/host/' <<< "$assets" | grep -vxE 'assets/host/(bundle\.js|bundle\.js\.map|app\.json|capabilities\.json)' || true)
[ -z "$extra_host" ] || bad "assets/host/ has more than the Host bundle: $(echo $extra_host)"
fixtures=$(grep -iE 'fixture|(^|/)test/' <<< "$assets" || true)
[ -z "$fixtures" ] || bad "fixture or test assets: $(echo $fixtures)"

if [ "$(unzip -p "$apk" 'classes*.dex' 2>/dev/null | LC_ALL=C grep -ac 'morph0-debug://' || true)" != 0 ]; then
  warn "dex still holds the morph0-debug:// fixture strings (minify is off; the branch is gated by BuildConfig.DEBUG)"
fi
if [ "$(unzip -p "$apk" assets/host/bundle.js 2>/dev/null | LC_ALL=C grep -ac 'codex-script' || true)" != 0 ]; then
  warn "bundle.js still holds the scripted Agent (gated: host.ping debug=false, and Kotlin refuses test/ in release)"
fi

if [ "$fail" = 0 ]; then
  echo "release checks ok: $(basename "$apk") is not debuggable and has no debug entry points"
else
  exit 1
fi
