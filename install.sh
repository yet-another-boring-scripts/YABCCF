#!/bin/sh
# Applies YABCCF on top of an installed @cloudcli-ai/cloudcli 1.37.11. Usage: ./install.sh [path-to-package]
set -eu
APP="${1:-$(npm root -g)/@cloudcli-ai/cloudcli}"
HERE=$(cd "$(dirname "$0")" && pwd)
VERSION=$(node -p "require('$APP/package.json').version")
[ "$VERSION" = "1.37.11" ] || { echo "YABCCF targets @cloudcli-ai/cloudcli 1.37.11, found $VERSION at $APP" >&2; exit 1; }
BACKUP="$APP.yabccf-backup-$(date +%Y%m%d%H%M%S)"
mkdir -p "$BACKUP"
cp -a "$APP/dist/index.html" "$APP/dist/sw.js" "$APP/dist/manifest.json" "$APP/dist-server" "$BACKUP/"
cp -a "$HERE/overlay/dist-server/." "$APP/dist-server/"
# The patched bundle and the stock lazy chunks live in one directory so the chunks import the same module instance.
mkdir -p "$APP/dist/assets/yabccf"
for f in "$APP"/dist/assets/*.js; do
  case "$(basename "$f")" in index-*) ;; *) cp "$f" "$APP/dist/assets/yabccf/" ;; esac
done
cp "$HERE/overlay/dist/assets/yabccf/index-BYQr8OGp.js" "$APP/dist/assets/yabccf/"
cp "$HERE/overlay/dist/index.html" "$HERE/overlay/dist/sw.js" "$HERE/overlay/dist/manifest.json" "$APP/dist/"
# UI plugins that ship with YABCCF (Settings → Plugins can switch them off).
mkdir -p "$HOME/.claude-code-ui/plugins"
cp -R "$HERE"/plugins/. "$HOME/.claude-code-ui/plugins/"
# The token-saving plugins (yabtsp) come along when no plugin is installed yet; best effort, never fails the install.
PLUGINS="${CLOUDCLI_AGENT_PLUGINS_DIR:-$HOME/.cloudcli/agent-plugins}"
if [ -z "${YABCCF_NO_PLUGINS:-}" ] && [ -z "$(find "$PLUGINS" -maxdepth 1 \( -name '*.ts' -o -name '*.js' -o -name '*.mjs' \) 2>/dev/null | head -n 1)" ]; then
  mkdir -p "$PLUGINS"
  if curl -fsSL https://github.com/yet-another-boring-scripts/yabtsp/archive/refs/heads/main.tar.gz | tar xz --strip-components=2 -C "$PLUGINS" yabtsp-main/plugins 2>/dev/null; then
    echo "Installed the yabtsp token-saving plugins into $PLUGINS (set YABCCF_NO_PLUGINS=1 to skip)"
  else
    echo "Could not fetch the yabtsp plugins; add them later, see the README." >&2
  fi
fi
echo "YABCCF installed into $APP"
echo "Backup of the replaced files: $BACKUP"
echo "Restart CloudCLI to load the server changes."
