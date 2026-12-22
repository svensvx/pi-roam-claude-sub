#!/bin/sh
# Packs the plugin as npm publishes it, installs the pack as Pi Roam installs an npm plugin (production packages, no
# peer packages, no install scripts), and runs the bridge's process test in that copy. Run it before a release, with
# Node 26 or newer on PATH (or in NODE).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
node=${NODE:-node}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cd "$here"
bun pm pack --destination "$work" --quiet >/dev/null
tar -xzf "$work"/*.tgz -C "$work"
cd "$work/package"
echo "packed files:"
find . -type f | sort | sed 's/^/  /'
bun install --production --omit=peer --ignore-scripts --no-save >/dev/null
test ! -e node_modules/@earendil-works/pi-roam || { echo "pi-roam was installed: the check needs a production install" >&2; exit 1; }
mkdir test
cp "$here/test/bridge.test.ts" test/
"$node" --test --test-timeout=60000 test/bridge.test.ts
