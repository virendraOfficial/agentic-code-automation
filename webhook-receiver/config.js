require('dotenv').config();

// Resolve sensitive tokens: prefer encrypted .credentials.json, fallback to .env
function resolveToken(envKey) {
  const envVal = process.env[envKey];
  // If .env says <encrypted>, must use credentials store
  if (envVal === '<encrypted>' || !envVal) {
    try {
      const creds = require('./credentials-manager');
      const decrypted = creds.getSystemToken(envKey);
      if (decrypted) return decrypted;
    } catch (e) {
      // credentials-manager not ready yet (circular or no master key) — fall through
    }
  }
  return envVal;
}

module.exports = {
  telegram: {
    botToken: resolveToken('TELEGRAM_BOT_TOKEN'),
    chatId: process.env.TELEGRAM_CHAT_ID, // non-sensitive, stays in .env
  },
  clickup: {
    apiToken: resolveToken('CLICKUP_API_TOKEN'),
    teamId: process.env.CLICKUP_TEAM_ID, // non-sensitive
    userId: process.env.CLICKUP_USER_ID || '88871996', // non-sensitive
  },
  server: {
    port: parseInt(process.env.WEBHOOK_PORT || '3050', 10),
  },
  paths: {
    taskQueue: `${process.env.HOME}/.claude/task-queue`,
    telegramEnv: `${process.env.HOME}/.claude/.env.telegram`,
    teamLeadCwd: `${process.env.HOME}/Fretron/fretron-integration-manager`,
  },
  maxConcurrentAgents: parseInt(process.env.MAX_CONCURRENT_AGENTS || '4', 10),
};
