#!/usr/bin/env bash
# PROTOTYPE (issue #9): run the same TSX in NSH's macOS (AppKit) dev host, in a phone-sized window, with hot reload.
# Click through it with the mouse; edit app/*.tsx and it reloads. Ctrl-C to stop.
# Not identical to Android: no system back button, no Android keyboard insets, macOS fonts.
set -euo pipefail
cd "$(dirname "$0")"
source ./tools.sh
cd app && exec "$NSH" run --window-size 412x900 "$@"
