#!/bin/bash
# Agni Code Bot — Startup Script
# Starts ngrok + webhook receiver + registers ClickUp webhook
# Usage: ./start.sh (or: bash ~/Fretron/agentic-code-automation/start.sh)

set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
WEBHOOK_DIR="$DIR/webhook-receiver"
LOG_FILE="/tmp/agni-code-bot.log"
PID_FILE="/tmp/agni-code-bot.pid"
WATCHDOG_PID_FILE="/tmp/agni-watchdog.pid"
WATCHDOG_LOG="/tmp/agni-watchdog.log"

echo "=== Agni Code Bot ==="

# Kill existing processes
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE")
  kill "$OLD_PID" 2>/dev/null && echo "[cleanup] Killed old process $OLD_PID" || true
  rm -f "$PID_FILE"
fi
pkill -f "ngrok http" 2>/dev/null && echo "[cleanup] Killed old ngrok" || true
pkill -f "cloudflared tunnel run" 2>/dev/null && echo "[cleanup] Killed old cloudflared" || true
pkill -f "webhook-receiver/index.js" 2>/dev/null && echo "[cleanup] Killed old webhook receiver" || true
if [ -f "$WATCHDOG_PID_FILE" ]; then
  OLD_WD_PID=$(cat "$WATCHDOG_PID_FILE")
  kill "$OLD_WD_PID" 2>/dev/null && echo "[cleanup] Killed old watchdog $OLD_WD_PID" || true
  rm -f "$WATCHDOG_PID_FILE"
fi
pkill -f "webhook-receiver/watchdog.js" 2>/dev/null && echo "[cleanup] Killed old watchdog" || true
sleep 1

# 1. Start tunnel — prefer cloudflared if configured, else ngrok
CLOUDFLARED_CONFIG="$HOME/.cloudflared/config.yml"
TUNNEL_MODE=""

if [ -f "$CLOUDFLARED_CONFIG" ] && command -v cloudflared &>/dev/null; then
  echo "[start] Cloudflare tunnel config found — using cloudflared"
  cloudflared tunnel run > /tmp/cloudflared.log 2>&1 &
  CLOUDFLARED_PID=$!
  echo "$CLOUDFLARED_PID" > /tmp/agni-cloudflared.pid
  sleep 3

  # Read TUNNEL_URL from .env
  TUNNEL_URL=$(grep '^TUNNEL_URL=' "$WEBHOOK_DIR/.env" 2>/dev/null | cut -d= -f2-)
  if [ -n "$TUNNEL_URL" ]; then
    NGROK_URL="$TUNNEL_URL"
    TUNNEL_MODE="cloudflared"
    echo "[start] cloudflared: $NGROK_URL"
  else
    echo "[warn] TUNNEL_URL not set in .env — falling back to ngrok"
    kill "$CLOUDFLARED_PID" 2>/dev/null || true
  fi
fi

if [ -z "$TUNNEL_MODE" ]; then
  echo "[start] Starting ngrok tunnel..."
  ngrok http 3050 --log=stdout > /tmp/ngrok.log 2>&1 &
  sleep 4

  NGROK_URL=$(curl -s http://localhost:4040/api/tunnels 2>/dev/null | python3 -c "
import json,sys
try:
    data=json.load(sys.stdin)
    for t in data.get('tunnels',[]):
        if t.get('proto')=='https':
            print(t['public_url'])
            break
except: pass
" 2>/dev/null)

  if [ -z "$NGROK_URL" ]; then
    echo "[error] ngrok failed to start. Check /tmp/ngrok.log"
    tail -5 /tmp/ngrok.log
    exit 1
  fi
  TUNNEL_MODE="ngrok"
  echo "[start] ngrok: $NGROK_URL"
fi

# 2. Start webhook receiver (detects ngrok, registers webhook)
echo "[start] Starting webhook receiver..."
cd "$WEBHOOK_DIR"
node index.js > "$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"
echo "[start] PID: $(cat $PID_FILE)"

# Wait for startup
sleep 4

# Show status
if kill -0 "$(cat $PID_FILE)" 2>/dev/null; then
  # Start watchdog
  echo "[start] Starting watchdog..."
  node "$WEBHOOK_DIR/watchdog.js" > "$WATCHDOG_LOG" 2>&1 &
  echo $! > "$WATCHDOG_PID_FILE"
  echo "[start] Watchdog PID: $(cat $WATCHDOG_PID_FILE)"

  echo ""
  echo "  tunnel:    $NGROK_URL ($TUNNEL_MODE)"
  echo "  webhook:   $NGROK_URL/webhook/clickup"
  echo "  local:     http://localhost:3050"
  echo "  health:    http://localhost:3050/health"
  echo "  logs:      tail -f $LOG_FILE"
  echo "  watchdog:  tail -f $WATCHDOG_LOG"
  echo ""
  echo "=== Ready ==="
else
  echo "[error] Failed to start. Check logs:"
  tail -20 "$LOG_FILE"
  exit 1
fi
