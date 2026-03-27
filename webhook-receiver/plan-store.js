const fs = require('fs');
const path = require('path');
const config = require('./config');

const PLANS_DIR = path.join(config.paths.taskQueue, 'plans');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * Save a versioned plan for a task.
 * Stores as plans/<taskId>/v1.md, v2.md, etc.
 * Returns the version number saved.
 */
function savePlan(taskId, planText) {
  const taskDir = path.join(PLANS_DIR, taskId);
  ensureDir(taskDir);

  const existing = fs.readdirSync(taskDir)
    .filter(f => /^v\d+\.md$/.test(f))
    .map(f => parseInt(f.match(/^v(\d+)\.md$/)[1], 10))
    .sort((a, b) => a - b);

  const nextVersion = existing.length > 0 ? existing[existing.length - 1] + 1 : 1;
  const filePath = path.join(taskDir, `v${nextVersion}.md`);

  const header = `<!-- plan v${nextVersion} | taskId: ${taskId} | saved: ${new Date().toISOString()} -->\n\n`;
  fs.writeFileSync(filePath, header + planText);

  return nextVersion;
}

/**
 * Get all plan versions for a task.
 * Returns array of { version, content, savedAt }.
 */
function getPlans(taskId) {
  const taskDir = path.join(PLANS_DIR, taskId);
  if (!fs.existsSync(taskDir)) return [];

  return fs.readdirSync(taskDir)
    .filter(f => /^v\d+\.md$/.test(f))
    .map(f => {
      const version = parseInt(f.match(/^v(\d+)\.md$/)[1], 10);
      const filePath = path.join(taskDir, f);
      const content = fs.readFileSync(filePath, 'utf8');
      const savedAt = fs.statSync(filePath).mtime.toISOString();
      return { version, content, savedAt };
    })
    .sort((a, b) => a.version - b.version);
}

/**
 * Get the latest plan version for a task.
 * Returns { version, content, savedAt } or null.
 */
function getLatestPlan(taskId) {
  const plans = getPlans(taskId);
  return plans.length > 0 ? plans[plans.length - 1] : null;
}

module.exports = { savePlan, getPlans, getLatestPlan };
