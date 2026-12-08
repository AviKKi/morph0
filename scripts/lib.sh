# Sourced by the other scripts: repo paths and the NSH pin (third_party/nsh/VERSION).
# shellcheck shell=bash
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE="$ROOT/.cache"
read -r NSH_TAG NSH_COMMIT < "$ROOT/third_party/nsh/VERSION"
export ROOT CACHE NSH_TAG NSH_COMMIT

: "${ANDROID_HOME:=${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
export ANDROID_HOME

die() { echo "error: $*" >&2; exit 1; }

# sha256 of stdin, portable between macOS and Linux.
sha256() { if command -v sha256sum >/dev/null; then sha256sum | cut -c1-64; else shasum -a 256 | cut -c1-64; fi; }

# Downloads $1 to $2 atomically (no half-written cache entries).
download() {
  local url="$1" dest="$2"
  mkdir -p "$(dirname "$dest")"
  curl -fSL --progress-bar --retry 3 -o "$dest.part" "$url"
  mv "$dest.part" "$dest"
}

# Sets NDK, NDK_REV and NDK_BIN (the LLVM toolchain's bin/) to a stable Android NDK r28+, which
# links for 16 KB pages. ANDROID_NDK_HOME (then CI's ANDROID_NDK_LATEST_HOME) wins if it qualifies;
# else the newest qualifying one under the SDK. Shared by build-compiler.sh and build-execution.sh.
find_ndk() {
  local d major host
  NDK=""
  for d in "${ANDROID_NDK_HOME:-}" "${ANDROID_NDK_LATEST_HOME:-}" $(ls -d "$ANDROID_HOME"/ndk/*/ 2>/dev/null | sort -V -r); do
    d="${d%/}"
    [ -n "$d" ] && [ -f "$d/source.properties" ] || continue
    grep -qE "^Pkg.Revision *=.*-(beta|rc)" "$d/source.properties" && continue # stable NDKs only
    major=$(sed -n 's/^Pkg.Revision *= *\([0-9]*\).*/\1/p' "$d/source.properties")
    if [ "${major:-0}" -ge 28 ]; then NDK="$d"; break; fi
  done
  [ -n "$NDK" ] || die "no Android NDK r28+ found; install one or set ANDROID_NDK_HOME"
  NDK_REV=$(sed -n 's/^Pkg.Revision *= *//p' "$NDK/source.properties")
  case "$(uname -s)" in Darwin) host=darwin-x86_64 ;; Linux) host=linux-x86_64 ;; *) die "unsupported OS" ;; esac
  NDK_BIN="$NDK/toolchains/llvm/prebuilt/$host/bin"
}

# Removes DIR's entries except KEEP and the `current` link, so a cache (and CI's copy of it)
# doesn't grow with every change.
prune() { # prune DIR KEEP
  local e
  for e in "$1"/*; do
    case "$(basename "$e")" in "$2" | current) ;; *) rm -rf "$e" ;; esac
  done
}
