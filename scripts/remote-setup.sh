#!/usr/bin/env bash
# Configure Missy's phone agent for remote use over Tailscale.
# Run on the Pi as the normal (non-root) user that owns iphone-control:
#   bash ~/homestream/scripts/remote-setup.sh
set -euo pipefail

fail() { echo "ERROR: $*" >&2; exit 1; }
info() { echo "==> $*"; }

[ "$(uname -s)" = "Linux" ] || fail "Run this on the Pi (Linux)."
[ "$(id -u)" -ne 0 ] || fail "Run as your normal user, NOT root (iphone-control forbids root)."

ICTL=$(command -v iphone-control || true)
if [ -z "$ICTL" ]; then
  for p in "$HOME/.local/bin/iphone-control" "/usr/local/bin/iphone-control" "$HOME/.cargo/bin/iphone-control"; do
    if [ -x "$p" ]; then ICTL="$p"; break; fi
  done
fi
[ -n "$ICTL" ] || fail "iphone-control not found. Install it first:
  curl -fsSLo iphone-control-install.sh https://github.com/Derrors/iphone-control/releases/latest/download/install.sh && sh iphone-control-install.sh"

# 1. Tailscale: install if needed, log in if needed, get the 100.x address.
if ! command -v tailscale >/dev/null 2>&1; then
  info "Installing Tailscale..."
  curl -fsSL https://tailscale.com/install.sh | sh
fi
if ! sudo tailscale status >/dev/null 2>&1; then
  info "Logging into Tailscale (open the auth URL it prints)..."
  sudo tailscale up
fi
TS_IP=$(tailscale ip -4 2>/dev/null | head -n1 || true)
[ -n "$TS_IP" ] || fail "No Tailscale IPv4 (100.x) found. Check: sudo tailscale status"
info "Tailscale IP: $TS_IP"

# 2. Enable viewer LAN/Tailscale mode in iphone-control's settings file.
ENV_FILE="$HOME/.config/iphone-control/env"
mkdir -p "$(dirname "$ENV_FILE")"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
if grep -q '^IPHONE_CONTROL_VIEWER_LAN=' "$ENV_FILE"; then
  sed -i 's/^IPHONE_CONTROL_VIEWER_LAN=.*/IPHONE_CONTROL_VIEWER_LAN=1/' "$ENV_FILE"
else
  printf '\nIPHONE_CONTROL_VIEWER_LAN=1\n' >> "$ENV_FILE"
fi
# Also allow the Tailscale MagicDNS name in the viewer's Host whitelist.
TS_DNS=$(sudo tailscale status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("Self",{}).get("DNSName","").rstrip("."))' 2>/dev/null || true)
if [ -n "$TS_DNS" ]; then
  if grep -q '^IPHONE_CONTROL_VIEWER_LAN_HOSTS=' "$ENV_FILE"; then
    sed -i "s#^IPHONE_CONTROL_VIEWER_LAN_HOSTS=.*#IPHONE_CONTROL_VIEWER_LAN_HOSTS=${TS_DNS}#" "$ENV_FILE"
  else
    printf 'IPHONE_CONTROL_VIEWER_LAN_HOSTS=%s\n' "$TS_DNS" >> "$ENV_FILE"
  fi
fi
info "Viewer LAN mode enabled in $ENV_FILE"

# 3. Restart the daemon AND install/start the viewer service.
"$ICTL" service restart
"$ICTL" service viewer install
"$ICTL" service viewer restart
sleep 2
info "iphone-control service status:"
"$ICTL" service status || true
VIEWER_PORT=$(grep -E '^IPHONE_CONTROL_VIEWER_PORT=' "$ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2 | tr -d '[:space:]')
VIEWER_PORT="${VIEWER_PORT:-8200}"
if ! (echo > /dev/tcp/127.0.0.1/"$VIEWER_PORT") >/dev/null 2>&1; then
  info "Viewer is not listening on $VIEWER_PORT — start it manually to see the error:"
  echo "  $ICTL viewer --lan"
fi

# 4. Point HomeStream's VIEW PHONE button at the Tailscale viewer URL.
DROPIN_DIR="/etc/systemd/system/homestream.service.d"
sudo mkdir -p "$DROPIN_DIR"
printf '[Service]\nEnvironment=IPHONE_CONTROL_VIEWER_URL=https://%s:%s\n' "$TS_IP" "$VIEWER_PORT" \
  | sudo tee "$DROPIN_DIR/remote.conf" >/dev/null
sudo systemctl daemon-reload
sudo systemctl restart homestream

# 5. Verify what the HUD will see.
VIEWER_URL=$(curl -s http://127.0.0.1:3000/api/jarvis | python3 -c 'import sys,json; print(json.load(sys.stdin).get("phone",{}).get("viewerUrl",""))' 2>/dev/null || true)
info "HUD viewerUrl: ${VIEWER_URL:-<unavailable - check homestream status>}"

cat <<EOF

Remote Missy is ready.

  HomeStream app base URL:  http://${TS_IP}:3000
  Phone control page:       https://${TS_IP}:${VIEWER_PORT}
  One-time viewer login:    iphone-control viewer token

On your iPhone's HomeStream app, set the server to http://${TS_IP}:3000,
then tap VIEW PHONE in Missy's HUD and log in once with the token above.
The viewer uses a self-signed cert the first time; verify its SHA-256
fingerprint against 'iphone-control service status' before continuing.
EOF
