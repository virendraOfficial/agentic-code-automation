const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CREDS_FILE = path.join(process.env.HOME, '.credentials.json');
const ALGORITHM = 'aes-256-gcm';

function getMasterKey() {
  const key = process.env.AGNI_MASTER_KEY;
  if (!key) throw new Error('AGNI_MASTER_KEY env var not set');
  // Derive a 32-byte key from the master key string
  return crypto.createHash('sha256').update(key).digest();
}

function encrypt(text) {
  const key = getMasterKey();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decrypt(encryptedStr) {
  const key = getMasterKey();
  const [ivHex, authTagHex, encrypted] = encryptedStr.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

function readCreds() {
  try {
    if (fs.existsSync(CREDS_FILE)) {
      return JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8'));
    }
  } catch (e) {}
  return {};
}

function writeCreds(creds) {
  fs.writeFileSync(CREDS_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 });
}

function getCredential(orgName) {
  const creds = readCreds();
  const entry = creds[orgName];
  if (!entry) return null;
  try {
    return {
      orgName,
      orgId: decrypt(entry.orgId),
      token: decrypt(entry.token),
    };
  } catch (err) {
    console.error(`[credentials] Failed to decrypt ${orgName}:`, err.message);
    return null;
  }
}

function setCredential(orgName, orgId, token) {
  const creds = readCreds();
  creds[orgName] = {
    orgId: encrypt(orgId),
    token: encrypt(token),
    updatedAt: new Date().toISOString(),
  };
  writeCreds(creds);
  console.log(`[credentials] Stored encrypted credential for ${orgName}`);
}

// --- Bot/API Token Management ---

const BOT_TOKEN_KEYS = {
  TELEGRAM_BOT_TOKEN: 'telegram_bot_token',
  CLICKUP_API_TOKEN: 'clickup_api_token',
};

function getSystemToken(envKey) {
  const creds = readCreds();
  const storeKey = BOT_TOKEN_KEYS[envKey];
  if (!storeKey) return null;

  const entry = creds.__system_tokens;
  if (!entry || !entry[storeKey]) return null;

  try {
    return decrypt(entry[storeKey]);
  } catch (err) {
    console.error(`[credentials] Failed to decrypt ${envKey}:`, err.message);
    return null;
  }
}

function setSystemToken(envKey, value) {
  const storeKey = BOT_TOKEN_KEYS[envKey];
  if (!storeKey) throw new Error(`Unknown system token key: ${envKey}`);

  const creds = readCreds();
  if (!creds.__system_tokens) creds.__system_tokens = {};
  creds.__system_tokens[storeKey] = encrypt(value);
  creds.__system_tokens.updatedAt = new Date().toISOString();
  writeCreds(creds);
  console.log(`[credentials] Stored encrypted system token: ${envKey}`);
}

function hasSystemTokens() {
  const creds = readCreds();
  return !!(creds.__system_tokens?.telegram_bot_token && creds.__system_tokens?.clickup_api_token);
}

/**
 * Migrate plaintext tokens from .env into encrypted .credentials.json.
 * Safe to call multiple times — skips if already migrated.
 */
function migrateFromEnv() {
  if (hasSystemTokens()) return false; // already migrated

  // Only migrate if AGNI_MASTER_KEY is set
  try { getMasterKey(); } catch (e) { return false; }

  const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
  const clickupToken = process.env.CLICKUP_API_TOKEN;

  if (telegramToken && telegramToken !== '<encrypted>') {
    setSystemToken('TELEGRAM_BOT_TOKEN', telegramToken);
  }
  if (clickupToken && clickupToken !== '<encrypted>') {
    setSystemToken('CLICKUP_API_TOKEN', clickupToken);
  }

  console.log('[credentials] Migrated tokens to encrypted store. Set .env values to <encrypted> when ready.');
  return true;
}

module.exports = {
  encrypt, decrypt, getCredential, setCredential,
  getSystemToken, setSystemToken, hasSystemTokens, migrateFromEnv,
};
