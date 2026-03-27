#!/bin/bash
# Setup encrypted QA credentials for Agni Code Bot
# Generates master key if not set, stores encrypted creds in ~/.credentials.json

set -e

CREDS_FILE="$HOME/.credentials.json"
ENV_FILE="$HOME/Fretron/agentic-code-automation/webhook-receiver/.env"

echo "=== Agni Credentials Setup ==="

# Generate or load master key
if [ -z "$AGNI_MASTER_KEY" ]; then
  # Check if already in .env
  EXISTING_KEY=$(grep '^AGNI_MASTER_KEY=' "$ENV_FILE" 2>/dev/null | cut -d= -f2-)
  if [ -n "$EXISTING_KEY" ]; then
    export AGNI_MASTER_KEY="$EXISTING_KEY"
    echo "[key] Loaded existing master key from .env"
  else
    # Generate new key
    export AGNI_MASTER_KEY=$(openssl rand -hex 32)
    echo "AGNI_MASTER_KEY=$AGNI_MASTER_KEY" >> "$ENV_FILE"
    echo "[key] Generated new master key and appended to .env"
  fi
else
  echo "[key] Using AGNI_MASTER_KEY from environment"
fi

echo ""

# Interactive credential entry
while true; do
  read -p "Organization name (or 'done' to finish): " ORG_NAME
  [ "$ORG_NAME" = "done" ] && break
  [ -z "$ORG_NAME" ] && continue

  read -p "  Org ID: " ORG_ID
  [ -z "$ORG_ID" ] && echo "  Skipped — empty org ID" && continue

  read -sp "  Auth Token: " AUTH_TOKEN
  echo ""
  [ -z "$AUTH_TOKEN" ] && echo "  Skipped — empty token" && continue

  # Use node to encrypt and store
  node -e "
    process.env.AGNI_MASTER_KEY = '$AGNI_MASTER_KEY';
    const cm = require('$HOME/Fretron/agentic-code-automation/webhook-receiver/credentials-manager');
    cm.setCredential('$ORG_NAME', '$ORG_ID', '$AUTH_TOKEN');
    console.log('  Stored encrypted credential for: $ORG_NAME');
  "
done

echo ""
echo "=== Done ==="
echo "Credentials file: $CREDS_FILE"
echo "Master key stored in: $ENV_FILE"
echo ""
echo "To retrieve credentials:"
echo "  curl http://localhost:3050/api/credentials/<orgName>"
