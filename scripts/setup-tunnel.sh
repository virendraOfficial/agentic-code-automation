#!/bin/bash
# Agni Code Bot — One-time Cloudflare Tunnel Setup
# Creates a permanent tunnel (replaces ngrok's ephemeral URLs)
# Usage: bash ~/Fretron/agentic-code-automation/scripts/setup-tunnel.sh

set -e

DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$DIR/webhook-receiver/.env"
TUNNEL_NAME="agni-code-bot"
CONFIG_FILE="$HOME/.cloudflared/config.yml"

echo "=== Agni Code Bot — Cloudflare Tunnel Setup ==="

# 1. Install cloudflared if missing
if ! command -v cloudflared &>/dev/null; then
  echo "[install] cloudflared not found — installing..."
  if command -v apt-get &>/dev/null; then
    curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
    echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared $(lsb_release -cs) main" | sudo tee /etc/apt/sources.list.d/cloudflared.list
    sudo apt-get update && sudo apt-get install -y cloudflared
  elif command -v brew &>/dev/null; then
    brew install cloudflared
  else
    echo "[error] Cannot auto-install cloudflared. Install manually: https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/installation/"
    exit 1
  fi
  echo "[install] cloudflared installed: $(cloudflared --version)"
else
  echo "[ok] cloudflared already installed: $(cloudflared --version)"
fi

# 2. Login to Cloudflare (interactive — opens browser)
echo ""
echo "[auth] Logging in to Cloudflare (this opens a browser)..."
cloudflared tunnel login
echo "[auth] Login successful"

# 3. Create tunnel (skip if already exists)
echo ""
EXISTING_TUNNEL=$(cloudflared tunnel list --output json 2>/dev/null | python3 -c "
import json,sys
try:
    tunnels = json.load(sys.stdin)
    for t in tunnels:
        if t.get('name') == '$TUNNEL_NAME':
            print(t['id'])
            break
except: pass
" 2>/dev/null)

if [ -n "$EXISTING_TUNNEL" ]; then
  TUNNEL_ID="$EXISTING_TUNNEL"
  echo "[tunnel] Tunnel '$TUNNEL_NAME' already exists: $TUNNEL_ID"
else
  echo "[tunnel] Creating tunnel '$TUNNEL_NAME'..."
  TUNNEL_ID=$(cloudflared tunnel create "$TUNNEL_NAME" 2>&1 | grep -oP 'Created tunnel .* with id \K[a-f0-9-]+')
  echo "[tunnel] Created tunnel: $TUNNEL_ID"
fi

if [ -z "$TUNNEL_ID" ]; then
  echo "[error] Failed to get tunnel ID"
  exit 1
fi

# 4. Write config.yml
echo ""
echo "[config] Writing $CONFIG_FILE..."
mkdir -p "$(dirname "$CONFIG_FILE")"
cat > "$CONFIG_FILE" <<YAML
tunnel: $TUNNEL_ID
credentials-file: $HOME/.cloudflared/$TUNNEL_ID.json

ingress:
  - hostname: agni.fretron.com
    service: http://localhost:3050
  - service: http_status:404
YAML
echo "[config] Written"

# 5. Derive tunnel URL and save to .env
TUNNEL_URL="https://agni.fretron.com"
echo ""
echo "[env] Saving TUNNEL_URL=$TUNNEL_URL to $ENV_FILE"

if grep -q '^TUNNEL_URL=' "$ENV_FILE" 2>/dev/null; then
  sed -i "s|^TUNNEL_URL=.*|TUNNEL_URL=$TUNNEL_URL|" "$ENV_FILE"
else
  echo "TUNNEL_URL=$TUNNEL_URL" >> "$ENV_FILE"
fi

# 6. DNS route (CNAME to tunnel)
echo ""
echo "[dns] Creating DNS route for agni.fretron.com..."
cloudflared tunnel route dns "$TUNNEL_NAME" agni.fretron.com 2>/dev/null || echo "[dns] Route may already exist — verify in Cloudflare dashboard"

# 7. Register webhooks with permanent URL
echo ""
echo "[webhook] Registering ClickUp webhook with $TUNNEL_URL..."
cd "$DIR/webhook-receiver"
node -e "
  const clickup = require('./clickup');
  clickup.registerWebhook('$TUNNEL_URL').then(() => {
    console.log('[webhook] ClickUp webhook registered');
  }).catch(err => {
    console.error('[webhook] ClickUp registration failed:', err.message);
  });
"

echo "[webhook] Registering GitHub webhook with $TUNNEL_URL..."
node -e "
  const gh = require('./github-listener');
  if (gh.registerWebhook) {
    gh.registerWebhook('$TUNNEL_URL').then(() => {
      console.log('[webhook] GitHub webhook registered');
    }).catch(err => {
      console.error('[webhook] GitHub registration failed:', err.message);
    });
  } else {
    console.log('[webhook] GitHub webhook registration not available — register manually');
  }
"

echo ""
echo "=== Setup Complete ==="
echo "  Tunnel ID:   $TUNNEL_ID"
echo "  Tunnel URL:  $TUNNEL_URL"
echo "  Config:      $CONFIG_FILE"
echo ""
echo "Start with:  bash $DIR/start.sh"
echo "The start script will auto-detect the tunnel config and use cloudflared instead of ngrok."
