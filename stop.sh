#!/bin/bash
# Stop Agni Code Bot
PID_FILE="/tmp/agni-code-bot.pid"
WATCHDOG_PID_FILE="/tmp/agni-watchdog.pid"

if [ -f "$PID_FILE" ]; then
  kill "$(cat $PID_FILE)" 2>/dev/null && echo "Webhook receiver stopped" || echo "Already stopped"
  rm -f "$PID_FILE"
fi
if [ -f "$WATCHDOG_PID_FILE" ]; then
  kill "$(cat $WATCHDOG_PID_FILE)" 2>/dev/null && echo "Watchdog stopped" || echo "Watchdog already stopped"
  rm -f "$WATCHDOG_PID_FILE"
fi
pkill -f "ngrok http" 2>/dev/null && echo "ngrok stopped" || echo "ngrok already stopped"
CLOUDFLARED_PID_FILE="/tmp/agni-cloudflared.pid"
if [ -f "$CLOUDFLARED_PID_FILE" ]; then
  kill "$(cat $CLOUDFLARED_PID_FILE)" 2>/dev/null && echo "cloudflared stopped" || echo "cloudflared already stopped"
  rm -f "$CLOUDFLARED_PID_FILE"
fi
pkill -f "cloudflared tunnel run" 2>/dev/null || true
pkill -f "webhook-receiver/index.js" 2>/dev/null || true
pkill -f "webhook-receiver/watchdog.js" 2>/dev/null || true
echo "Agni Code Bot stopped."
