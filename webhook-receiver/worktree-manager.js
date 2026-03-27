const fs = require('fs');
const { execSync } = require('child_process');

const REGISTRY_FILE = '/tmp/agni-worktrees.json';

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_FILE)) {
      return JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
    }
  } catch (e) {}
  return { worktrees: [] };
}

function saveRegistry(registry) {
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(registry, null, 2));
}

/**
 * Register a worktree in the registry.
 */
function registerWorktree(taskId, agentName, worktreePath, branch) {
  const registry = loadRegistry();
  registry.worktrees.push({
    taskId,
    agentName,
    worktreePath,
    branch,
    createdAt: new Date().toISOString(),
  });
  saveRegistry(registry);
  console.log(`[worktree] Registered: ${worktreePath} (task=${taskId}, agent=${agentName})`);
}

/**
 * Remove all worktrees for a given task.
 */
function cleanupWorktrees(taskId) {
  const registry = loadRegistry();
  const toRemove = registry.worktrees.filter(w => w.taskId === taskId);
  let removed = 0;

  for (const wt of toRemove) {
    try {
      execSync(`git worktree remove --force "${wt.worktreePath}"`, {
        stdio: 'pipe',
        timeout: 30000,
      });
      removed++;
      console.log(`[worktree] Removed: ${wt.worktreePath}`);
    } catch (err) {
      // worktree may already be gone
      console.warn(`[worktree] Failed to remove ${wt.worktreePath}: ${err.message}`);
      // Clean up directory manually if it exists
      try {
        if (fs.existsSync(wt.worktreePath)) {
          fs.rmSync(wt.worktreePath, { recursive: true, force: true });
          removed++;
        }
      } catch (e) {}
    }
  }

  registry.worktrees = registry.worktrees.filter(w => w.taskId !== taskId);
  saveRegistry(registry);
  return removed;
}

/**
 * Remove worktrees older than maxAgeMs (default 48h).
 */
function cleanupStaleWorktrees(maxAgeMs = 48 * 3600 * 1000) {
  const registry = loadRegistry();
  const now = Date.now();
  const stale = registry.worktrees.filter(w => {
    const age = now - new Date(w.createdAt).getTime();
    return age > maxAgeMs;
  });

  let removed = 0;
  for (const wt of stale) {
    try {
      execSync(`git worktree remove --force "${wt.worktreePath}"`, {
        stdio: 'pipe',
        timeout: 30000,
      });
      removed++;
      console.log(`[worktree] Stale removed: ${wt.worktreePath} (age: ${Math.round((now - new Date(wt.createdAt).getTime()) / 3600000)}h)`);
    } catch (err) {
      try {
        if (fs.existsSync(wt.worktreePath)) {
          fs.rmSync(wt.worktreePath, { recursive: true, force: true });
          removed++;
        }
      } catch (e) {}
    }
  }

  const staleIds = new Set(stale.map(w => `${w.taskId}:${w.worktreePath}`));
  registry.worktrees = registry.worktrees.filter(w => !staleIds.has(`${w.taskId}:${w.worktreePath}`));
  saveRegistry(registry);
  return removed;
}

/**
 * List all worktrees for a task.
 */
function getWorktrees(taskId) {
  const registry = loadRegistry();
  return registry.worktrees.filter(w => w.taskId === taskId);
}

module.exports = { registerWorktree, cleanupWorktrees, cleanupStaleWorktrees, getWorktrees, REGISTRY_FILE };
