#!/bin/sh
# Applies YABCCF on top of an installed @cloudcli-ai/cloudcli 1.37.11. Usage: ./install.sh [path-to-package]
set -eu
APP="${1:-$(npm root -g)/@cloudcli-ai/cloudcli}"
HERE=$(cd "$(dirname "$0")" && pwd)
VERSION=$(node -p "require('$APP/package.json').version")
[ "$VERSION" = "1.37.11" ] || { echo "YABCCF targets @cloudcli-ai/cloudcli 1.37.11, found $VERSION at $APP" >&2; exit 1; }
BACKUP="$APP.yabccf-backup-$(date +%Y%m%d%H%M%S)"
mkdir -p "$BACKUP"
cp -a "$APP/dist/index.html" "$APP/dist/sw.js" "$APP/dist-server" "$BACKUP/"
cp -a "$HERE/overlay/dist-server/." "$APP/dist-server/"
# The patched bundle and the stock lazy chunks live in one directory so the chunks import the same module instance.
mkdir -p "$APP/dist/assets/yabccf"
for f in "$APP"/dist/assets/*.js; do
  case "$(basename "$f")" in index-*) ;; *) cp "$f" "$APP/dist/assets/yabccf/" ;; esac
done
cp "$HERE/overlay/dist/assets/yabccf/index-BYQr8OGp.js" "$APP/dist/assets/yabccf/"
cp "$HERE/overlay/dist/index.html" "$HERE/overlay/dist/sw.js" "$APP/dist/"
echo "YABCCF installed into $APP"
echo "Backup of the replaced files: $BACKUP"
echo "Restart CloudCLI to load the server changes."
