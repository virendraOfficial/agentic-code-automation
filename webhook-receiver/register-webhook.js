#!/usr/bin/env node

// Usage: node register-webhook.js <tunnel-url>
// Registers a ClickUp webhook pointing to <tunnel-url>/webhook/clickup
// Reads CLICKUP_API_TOKEN and CLICKUP_TEAM_ID from .env

require('dotenv').config();
const axios = require('axios');

const API_BASE = 'https://api.clickup.com/api/v2';

async function main() {
  const tunnelUrl = process.argv[2];
  if (!tunnelUrl) {
    console.error('Usage: node register-webhook.js <tunnel-url>');
    console.error('Example: node register-webhook.js https://abc123.ngrok.io');
    process.exit(1);
  }

  const apiToken = process.env.CLICKUP_API_TOKEN;
  const teamId = process.env.CLICKUP_TEAM_ID;

  if (!apiToken || !teamId) {
    console.error('Missing CLICKUP_API_TOKEN or CLICKUP_TEAM_ID in .env');
    process.exit(1);
  }

  const headers = {
    Authorization: apiToken,
    'Content-Type': 'application/json',
  };

  const endpoint = `${tunnelUrl}/webhook/clickup`;

  // 1. List existing webhooks
  console.log(`[register] Listing existing webhooks for team ${teamId}...`);
  const { data: existing } = await axios.get(
    `${API_BASE}/team/${teamId}/webhook`,
    { headers }
  );

  // 2. Remove old ones matching /webhook/clickup
  for (const wh of existing.webhooks || []) {
    if (wh.endpoint && wh.endpoint.includes('/webhook/clickup')) {
      console.log(`[register] Removing old webhook ${wh.id} -> ${wh.endpoint}`);
      await axios.delete(`${API_BASE}/webhook/${wh.id}`, { headers });
    }
  }

  // 3. Register new webhook
  console.log(`[register] Creating webhook -> ${endpoint}`);
  const { data } = await axios.post(
    `${API_BASE}/team/${teamId}/webhook`,
    {
      endpoint,
      events: [
        'taskAssigneeUpdated',
        'taskStatusUpdated',
      ],
    },
    { headers }
  );

  console.log(`[register] Webhook registered: ${data.id} -> ${endpoint}`);
  console.log('[register] Done.');
}

main().catch(err => {
  console.error(`[register] Fatal: ${err.message}`);
  process.exit(1);
});
