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
