#!/bin/sh
# Clones the committed files as Pi Roam gets them from GitHub, installs their packages as Pi Roam does (production
# packages, no peer packages, no install scripts), and runs the bridge's process test in that copy. Run it before a
# release, with Node 26 or newer on PATH (or in NODE).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
node=${NODE:-node}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

test -z "$(git -C "$here" status --porcelain)" || echo "note: files that are not committed are not checked" >&2
git clone --quiet --depth 1 "file://$here" "$work/plugin"
cd "$work/plugin"
bun install --production --omit=peer --ignore-scripts --no-save >/dev/null
test ! -e node_modules/@earendil-works/pi-roam || { echo "pi-roam was installed: the check needs a production install" >&2; exit 1; }
"$node" --test --test-timeout=60000 test/bridge.test.ts
