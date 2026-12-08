#!/bin/sh
# Rolls CloudCLI out on a fresh Debian/Ubuntu/Fedora-family server. The desktop client pipes this file into `sh -s` over SSH.
#   YABCCF_MODE=personal|production   YABCCF_ADMIN_USER / YABCCF_ADMIN_PASS   YABCCF_PORT (3001)
# Safe to run again: it upgrades in place. Last line on success: YABCCF_RESULT {json}.
# YABCCF_ROOT=<dir> puts the service files under that dir instead of the system ones (used by tests, with stub commands).
set -eu

MODE="${YABCCF_MODE:-personal}"
PORT="${YABCCF_PORT:-3001}"
ADMIN_USER="${YABCCF_ADMIN_USER:-admin}"
ADMIN_PASS="${YABCCF_ADMIN_PASS:-}"
SVC_USER="${YABCCF_SERVICE_USER:-yabccf}"
HOME_DIR="${YABCCF_ROOT:-}/var/lib/$SVC_USER"
UNIT="${YABCCF_ROOT:-}/etc/systemd/system/yabccf.service"
REPO_TARBALL="${YABCCF_TARBALL:-https://github.com/yet-another-boring-scripts/YABCCF/archive/refs/heads/main.tar.gz}"
CLOUDCLI_VERSION=1.37.11

say() { printf '==> %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

case "$MODE" in personal|production) ;; *) fail "mode must be personal or production, got '$MODE'" ;; esac
case "$PORT" in ''|*[!0-9]*) fail "bad port '$PORT'" ;; esac
case "$ADMIN_USER" in *[!A-Za-z0-9._-]*|'') fail "admin name: letters, digits, . _ - only" ;; esac
[ "${#ADMIN_USER}" -ge 3 ] || fail "admin name needs 3+ characters"
[ "${#ADMIN_PASS}" -ge 8 ] || fail "admin password needs 8+ characters"

if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo -n"; $SUDO true 2>/dev/null || fail "need root, or a user with passwordless sudo"; fi

PM=""
if command -v apt-get >/dev/null 2>&1; then PM=apt; elif command -v dnf >/dev/null 2>&1; then PM=dnf; fi
[ -n "$PM" ] || fail "only apt (Debian, Ubuntu) and dnf (Fedora, RHEL) systems are supported"

install_packages() {
  if [ "$PM" = apt ]; then
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates tar gzip build-essential python3 "$@"
  else
    $SUDO dnf install -y -q curl ca-certificates tar gzip gcc-c++ make python3 "$@"
  fi
}

node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]; }

say "Installing prerequisites"
install_packages
if ! node_ok; then
  say "Installing Node.js 22"
  if [ "$PM" = apt ]; then curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO bash -; else curl -fsSL https://rpm.nodesource.com/setup_22.x | $SUDO bash -; fi
  install_packages nodejs
  node_ok || fail "Node.js 22 or newer is required and could not be installed"
fi

say "Installing CloudCLI $CLOUDCLI_VERSION"
$SUDO npm install -g "@cloudcli-ai/cloudcli@$CLOUDCLI_VERSION" >/dev/null
APP="$(npm root -g)/@cloudcli-ai/cloudcli"
[ -d "$APP" ] || fail "CloudCLI was not installed at $APP"

if ! id "$SVC_USER" >/dev/null 2>&1; then
  say "Creating the service user $SVC_USER"
  $SUDO useradd --system --create-home --home-dir "/var/lib/$SVC_USER" --shell /bin/bash "$SVC_USER"
fi
$SUDO mkdir -p "$HOME_DIR/.cloudcli/agent-plugins"

say "Applying CloudCLI"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
curl -fsSL "$REPO_TARBALL" | tar xz --strip-components=1 -C "$WORK"
CLOUDCLI_AGENT_PLUGINS_DIR="$HOME_DIR/.cloudcli/agent-plugins" $SUDO sh "$WORK/install.sh" "$APP" >/dev/null
$SUDO chown -R "$SVC_USER:$SVC_USER" "$HOME_DIR"

START="$(command -v node) $APP/dist-server/server/index.js"
if [ -d /run/systemd/system ] || [ -n "${YABCCF_ROOT:-}" ]; then
  say "Starting the service (systemd)"
  $SUDO mkdir -p "$(dirname "$UNIT")"
  $SUDO tee "$UNIT" >/dev/null <<EOF
[Unit]
Description=CloudCLI
After=network-online.target

[Service]
User=$SVC_USER
Environment=HOME=/var/lib/$SVC_USER
Environment=HOST=0.0.0.0
Environment=SERVER_PORT=$PORT
ExecStart=$START
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable yabccf >/dev/null 2>&1
  $SUDO systemctl restart yabccf
else
  say "No systemd here: starting in the background (it will not survive a reboot)"
  $SUDO pkill -u "$SVC_USER" -f "dist-server/server/index.js" 2>/dev/null || true
  if [ -z "$SUDO" ]; then AS_SVC="runuser -u $SVC_USER --"; else AS_SVC="sudo -n -u $SVC_USER"; fi
  $AS_SVC env HOME="/var/lib/$SVC_USER" HOST=0.0.0.0 SERVER_PORT="$PORT" nohup $START >"$HOME_DIR/yabccf.log" 2>&1 &
fi
if command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -q "Status: active"; then $SUDO ufw allow "$PORT/tcp" >/dev/null; fi

say "Waiting for the server"
up=""
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then up=1; break; fi
  sleep 2
done
[ -n "$up" ] || fail "the server did not answer on port $PORT (see: journalctl -u yabccf)"

# The first account on a fresh server becomes the admin. JSON is built by node so no password is ever quoted by hand.
api() { # method path json
  if [ -n "$TOKEN" ]; then
    curl -fsS -X "$1" -H 'content-type: application/json' -H "authorization: Bearer $TOKEN" --data "$3" "http://127.0.0.1:$PORT$2"
  else
    curl -fsS -X "$1" -H 'content-type: application/json' --data "$3" "http://127.0.0.1:$PORT$2"
  fi
}
BODY="$(node -e 'console.log(JSON.stringify({username:process.env.YABCCF_ADMIN_USER,password:process.env.YABCCF_ADMIN_PASS}))')"
TOKEN=""
CREATED=true
if ! REG="$(api POST /api/auth/register "$BODY" 2>/dev/null)"; then
  CREATED=false
  say "The server already has an account: keeping it"
  REG="$(api POST /api/auth/login "$BODY" 2>/dev/null || true)"
fi
TOKEN="$(printf '%s' "$REG" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).token||"")}catch{console.log("")}})')"
if [ "$MODE" = production ]; then
  [ -n "$TOKEN" ] || fail "production mode needs the admin account: sign in with the existing admin and switch it on at /admin"
  say "Switching Production Server mode on"
  api PUT /api/admin/mode '{"enabled":true}' >/dev/null
fi

printf 'YABCCF_RESULT {"port":%s,"mode":"%s","admin":"%s","created":%s}\n' "$PORT" "$MODE" "$ADMIN_USER" "$CREATED"
