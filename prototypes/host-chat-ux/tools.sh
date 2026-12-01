# PROTOTYPE helper, sourced by run.sh / run-macos.sh: makes sure the NSH v0.7.2 CLI is available as $NSH.
# Downloads the release tarball once into prototypes/host-chat-ux/.tools/ (gitignored).
NSH_VERSION=v0.7.2
TOOLS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/.tools"
if command -v nsh >/dev/null && nsh --version | grep -q "0.7.2"; then
  NSH="$(command -v nsh)"
else
  NSH="$TOOLS/nsh/bin/nsh"
  if [ ! -x "$NSH" ]; then
    mkdir -p "$TOOLS"
    echo "→ downloading nsh $NSH_VERSION CLI (macOS arm64) into $TOOLS"
    curl -fsSL -o "$TOOLS/nsh.tar.gz" "https://github.com/longbridge/nsh/releases/download/$NSH_VERSION/nsh-macos-arm64.tar.gz"
    tar xzf "$TOOLS/nsh.tar.gz" -C "$TOOLS" && rm "$TOOLS/nsh.tar.gz"
    xattr -dr com.apple.quarantine "$TOOLS/nsh" 2>/dev/null || true
  fi
fi
