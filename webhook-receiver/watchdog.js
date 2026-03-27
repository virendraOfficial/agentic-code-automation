const http = require('http');
const { execSync, exec } = require('child_process');
const path = require('path');

const HEALTH_URL = 'http://localhost:3050/health';
const CHECK_INTERVAL_MS = 60 * 1000; // 60s
const MAX_FAILURES = 3;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const START_SCRIPT = path.join(__dirname, '..', 'start.sh');

let consecutiveFailures = 0;

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(HEALTH_URL, { timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          resolve(data.status === 'ok');
        } catch (e) {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function sendTelegramAlert(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.error('[watchdog] No Telegram credentials — cannot alert');
    return;
  }
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const payload = JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text });
  try {
    execSync(`curl -s -X POST "${url}" -H "Content-Type: application/json" -d '${payload.replace(/'/g, "'\\''")}'`, {
      timeout: 10000,
    });
  } catch (e) {
    console.error(`[watchdog] Telegram alert failed: ${e.message}`);
  }
}

function restart() {
  console.log('[watchdog] Restarting via start.sh...');
  exec(`bash "${START_SCRIPT}"`, (err, stdout, stderr) => {
    if (err) {
      console.error(`[watchdog] Restart failed: ${err.message}`);
      sendTelegramAlert(`[Agni Watchdog] Restart FAILED: ${err.message}`);
    } else {
      console.log(`[watchdog] Restart output: ${stdout}`);
    }
  });
}

async function tick() {
  const healthy = await checkHealth();

  if (healthy) {
    if (consecutiveFailures > 0) {
      console.log(`[watchdog] Recovered after ${consecutiveFailures} failure(s)`);
    }
    consecutiveFailures = 0;
    return;
  }

  consecutiveFailures++;
  console.warn(`[watchdog] Health check failed (${consecutiveFailures}/${MAX_FAILURES})`);

  if (consecutiveFailures >= MAX_FAILURES) {
    const msg = `[Agni Watchdog] Server down (${MAX_FAILURES} consecutive failures). Restarting...`;
    console.error(msg);
    sendTelegramAlert(msg);
    restart();
    consecutiveFailures = 0; // reset after restart attempt
  }
}

// --- Main ---

console.log('[watchdog] Started — checking health every 60s');
console.log(`[watchdog] PID: ${process.pid}`);

// Initial check after 10s (give server time to boot)
setTimeout(tick, 10000);
setInterval(tick, CHECK_INTERVAL_MS);
