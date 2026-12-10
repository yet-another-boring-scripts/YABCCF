#!/bin/sh
# Runs the tests that ship in overlay/ against the installed copies (run ./install.sh first).
set -eu
APP="${CLOUDCLI_APP:-$(npm root -g)/@cloudcli-ai/cloudcli}"
cd "$(dirname "$0")/../overlay/dist-server/server/modules"
exec node --test $(find . -name '*.test.js' | sed "s#^\./#$APP/dist-server/server/modules/#")
