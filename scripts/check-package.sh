#!/bin/sh
# Clones the committed files as Pi Roam gets them from GitHub, installs their packages with the same npm command, and runs
# the bridge's process test in that copy. The install must bring no Pi Roam and no copy of Claude Code. Run it before a
# release, with Node 26 or newer on PATH (or in NODE).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
node=${NODE:-node}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

test -z "$(git -C "$here" status --porcelain)" || echo "note: files that are not committed are not checked" >&2
git clone --quiet --depth 1 "file://$here" "$work/plugin"
cd "$work/plugin"
bunx npm install --omit=dev --legacy-peer-deps --ignore-scripts --no-audit --no-fund --loglevel=error
test ! -e node_modules/@earendil-works/pi-roam || { echo "the install brought pi-roam" >&2; exit 1; }
test -z "$(find node_modules -name 'claude*' -type f -size +10000k)" || { echo "the install brought a copy of Claude Code" >&2; exit 1; }
echo "installed: $(du -sh node_modules | cut -f1)"
"$node" --test --test-timeout=60000 test/bridge.test.ts
