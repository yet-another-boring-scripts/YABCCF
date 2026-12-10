#!/bin/sh
# Rebuilds src/bundle.pretty.js (not stored in git): pretty-print the stock 1.37.11 UI bundle, then apply patches/client-bundle.diff.
# Usage: CLOUDCLI_APP=<installed @cloudcli-ai/cloudcli, used for its Babel> tools/make-pretty.sh
# The stock bundle comes from the npm tarball (the installed copy may already be patched). A fresh pretty-print
# of stock plus the patch was verified byte-identical to the file that used to be committed.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
(cd "$TMP" && npm pack --silent @cloudcli-ai/cloudcli@1.37.11 >/dev/null 2>&1 && tar xzf ./*.tgz)
node --max-old-space-size=3000 "$ROOT/tools/pretty.mjs" "$TMP"/package/dist/assets/index-*.js "$ROOT/src/bundle.pretty.js"
patch -s "$ROOT/src/bundle.pretty.js" "$ROOT/patches/client-bundle.diff"
echo "wrote src/bundle.pretty.js"
