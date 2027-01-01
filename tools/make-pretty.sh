#!/bin/sh
# Writes src/bundle.pretty.js (not stored in git): the shipped UI bundle, pretty-printed so it can be read and diffed.
# Usage: CLOUDCLI_APP=<installed @cloudcli-ai/cloudcli, used for its Babel> tools/make-pretty.sh
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
node "$ROOT/tools/pretty.mjs" "$ROOT/overlay/dist/assets/yabccf/index-BYQr8OGp.js" "$ROOT/src/bundle.pretty.js"
echo "wrote src/bundle.pretty.js"
