const fs = require('fs');
const path = require('path');
const config = require('./config');

const CONV_DIR = path.join(config.paths.taskQueue, 'conversation');

function ensureDir() {
  if (!fs.existsSync(CONV_DIR)) fs.mkdirSync(CONV_DIR, { recursive: true });
}

function getLogPath(taskId) {
  ensureDir();
  return path.join(CONV_DIR, `${taskId}.md`);
}

function timestamp() {
  return new Date().toLocaleTimeString('en-GB', { hour12: false });
}

/**
 * Append a line to the conversation log.
 * @param {string} taskId
 * @param {'USER'|'SYSTEM'|'AGENT'|'BUTTON'} sender
 * @param {string} message
 */
function append(taskId, sender, message) {
  if (!taskId || !message) return;
  const logPath = getLogPath(taskId);
  const line = `[${timestamp()}] ${sender} → ${message.replace(/\n/g, ' ').substring(0, 500)}\n`;
  try {
    fs.appendFileSync(logPath, line);
  } catch (e) {
    console.error(`[conv-log] Failed to write: ${e.message}`);
  }
}

/**
 * Read the full conversation log for a task.
 * @param {string} taskId
 * @returns {string} Full log content or empty string
 */
function read(taskId) {
  const logPath = getLogPath(taskId);
  try {
    return fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
  } catch (e) {
    return '';
  }
}

module.exports = { append, read, getLogPath };
