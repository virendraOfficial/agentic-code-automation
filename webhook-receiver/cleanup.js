const fs = require('fs');
const path = require('path');
const config = require('./config');

// Per-type retention in days. Overridable via .env: RETENTION_<TYPE>_DAYS
const RETENTION_DAYS = {
  pending: parseInt(process.env.RETENTION_PENDING_DAYS || '7', 10),
  approved: parseInt(process.env.RETENTION_APPROVED_DAYS || '7', 10),
  'in-progress': Infinity, // never auto-delete
  completed: parseInt(process.env.RETENTION_COMPLETED_DAYS || '30', 10),
  activity: parseInt(process.env.RETENTION_ACTIVITY_DAYS || '30', 10),
  context: parseInt(process.env.RETENTION_CONTEXT_DAYS || '7', 10),
  'telegram-responses': parseInt(process.env.RETENTION_TELEGRAM_RESPONSES_DAYS || '2', 10),
  instructions: parseInt(process.env.RETENTION_INSTRUCTIONS_DAYS || '2', 10),
  metrics: parseInt(process.env.RETENTION_METRICS_DAYS || '90', 10),
  plans: parseInt(process.env.RETENTION_PLANS_DAYS || '30', 10),
  ledger: parseInt(process.env.RETENTION_LEDGER_DAYS || '30', 10),
  conversation: parseInt(process.env.RETENTION_CONVERSATION_DAYS || '30', 10),
  'org-context': parseInt(process.env.RETENTION_ORG_CONTEXT_DAYS || '7', 10),
};

function daysToMs(days) {
  if (days === Infinity) return Infinity;
  return days * 24 * 60 * 60 * 1000;
}

function cleanDir(dirPath, retentionMs, now) {
  let removed = 0;
  if (!fs.existsSync(dirPath) || retentionMs === Infinity) return 0;

  for (const entry of fs.readdirSync(dirPath)) {
    const entryPath = path.join(dirPath, entry);
    const stat = fs.statSync(entryPath);
    const age = now - stat.mtimeMs;

    if (age > retentionMs) {
      if (stat.isDirectory()) {
        fs.rmSync(entryPath, { recursive: true, force: true });
      } else {
        fs.unlinkSync(entryPath);
      }
      removed++;
    }
  }
  return removed;
}

function cleanup() {
  const now = Date.now();
  let removed = 0;

  // 1. Clean state.json — remove completed/stopped tasks per their retention
  const statePath = path.join(config.paths.taskQueue, 'state.json');
  if (fs.existsSync(statePath)) {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const completedRetMs = daysToMs(RETENTION_DAYS.completed);
    for (const [taskId, task] of Object.entries(state.tasks || {})) {
      if (['completed', 'stopped'].includes(task.status)) {
        const age = now - new Date(task.completedAt || task.startedAt).getTime();
        if (age > completedRetMs) {
          delete state.tasks[taskId];
          delete state.signals[taskId];
          removed++;
        }
      }
    }
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  }

  // 2. Clean queue directories
  const queueDirs = ['pending', 'approved', 'in-progress', 'completed'];
  for (const dir of queueDirs) {
    removed += cleanDir(
      path.join(config.paths.taskQueue, dir),
      daysToMs(RETENTION_DAYS[dir]),
      now
    );
  }

  // 3. Clean activity logs
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'activity'),
    daysToMs(RETENTION_DAYS.activity),
    now
  );

  // 4. Clean telegram responses
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'telegram-responses'),
    daysToMs(RETENTION_DAYS['telegram-responses']),
    now
  );

  // 5. Clean context
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'context'),
    daysToMs(RETENTION_DAYS.context),
    now
  );

  // 6. Clean instructions
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'instructions'),
    daysToMs(RETENTION_DAYS.instructions),
    now
  );

  // 7. Clean metrics
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'metrics'),
    daysToMs(RETENTION_DAYS.metrics),
    now
  );

  // 8. Clean plans
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'plans'),
    daysToMs(RETENTION_DAYS.plans),
    now
  );

  // 8.5. Clean session ledgers
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'ledger'),
    daysToMs(RETENTION_DAYS.ledger),
    now
  );

  // 8.6. Clean conversation logs
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'conversation'),
    daysToMs(RETENTION_DAYS.conversation),
    now
  );

  // 8.7. Clean org-context
  removed += cleanDir(
    path.join(config.paths.taskQueue, 'org-context'),
    daysToMs(RETENTION_DAYS['org-context']),
    now
  );

  // 9. Clean stale git worktrees (>48h)
  try {
    const { cleanupStaleWorktrees } = require('./worktree-manager');
    const staleWt = cleanupStaleWorktrees();
    if (staleWt > 0) console.log(`[cleanup] Removed ${staleWt} stale worktrees`);
    removed += staleWt;
  } catch (e) {}

  // 10. Clean team-lead logs in /tmp
  const tmpRetMs = daysToMs(2); // always 2 days for tmp
  try {
    for (const file of fs.readdirSync('/tmp')) {
      if (file.startsWith('team-lead-') || file.startsWith('review-')) {
        const filePath = path.join('/tmp', file);
        const age = now - fs.statSync(filePath).mtimeMs;
        if (age > tmpRetMs) {
          fs.unlinkSync(filePath);
          removed++;
        }
      }
    }
  } catch (e) {}

  return removed;
}

module.exports = { cleanup, RETENTION_DAYS };

// Run directly: node cleanup.js
if (require.main === module) {
  const count = cleanup();
  const summary = Object.entries(RETENTION_DAYS)
    .map(([k, v]) => `${k}: ${v === Infinity ? 'never' : v + 'd'}`)
    .join(', ');
  console.log(`[cleanup] Removed ${count} stale files (retention: ${summary})`);
}
