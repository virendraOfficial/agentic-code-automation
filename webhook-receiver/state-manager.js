const fs = require('fs');
const path = require('path');
const config = require('./config');

const STATE_FILE = path.join(config.paths.taskQueue, 'state.json');
const LOCK_FILE = STATE_FILE + '.lock';
const LOCK_TIMEOUT_MS = 5000;
const LOCK_SPIN_MS = 50;

// --- File Lock ---

function acquireLock() {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      // O_EXCL — fails if file already exists (atomic)
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx' });
      return true;
    } catch (err) {
      if (err.code === 'EEXIST') {
        // Check if lock is stale (holder process dead)
        try {
          const pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10);
          if (pid && !isProcessAlive(pid)) {
            fs.unlinkSync(LOCK_FILE);
            continue; // retry immediately
          }
        } catch (e) {
          // lock file disappeared between check and read — retry
          continue;
        }
        // Spin wait
        const waitUntil = Date.now() + LOCK_SPIN_MS;
        while (Date.now() < waitUntil) { /* busy wait */ }
        continue;
      }
      throw err;
    }
  }
  console.error('[state-manager] Lock acquisition timed out after 5s');
  throw new Error('State lock timeout');
}

function releaseLock() {
  try {
    fs.unlinkSync(LOCK_FILE);
  } catch (e) {
    // already removed — fine
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

function withLock(fn) {
  acquireLock();
  try {
    return fn();
  } finally {
    releaseLock();
  }
}

// --- State Read/Write (locked) ---

function getState() {
  return withLock(() => {
    try {
      if (fs.existsSync(STATE_FILE)) {
        return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      }
    } catch (e) {}
    return { tasks: {}, signals: {} };
  });
}

function saveState(state) {
  withLock(() => {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  });
}

function getTaskState(taskId) {
  const state = getState();
  return state.tasks[taskId] || null;
}

function updateTaskState(taskId, updates) {
  return withLock(() => {
    let state;
    try {
      if (fs.existsSync(STATE_FILE)) {
        state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      }
    } catch (e) {}
    if (!state) state = { tasks: {}, signals: {} };

    if (!state.tasks[taskId]) {
      state.tasks[taskId] = { taskId, status: 'unknown', agents: {}, startedAt: new Date().toISOString() };
    }
    Object.assign(state.tasks[taskId], updates);
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    return state.tasks[taskId];
  });
}

function updateAgentState(taskId, agentName, updates) {
  withLock(() => {
    let state;
    try {
      if (fs.existsSync(STATE_FILE)) {
        state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      }
    } catch (e) {}
    if (!state) state = { tasks: {}, signals: {} };

    if (!state.tasks[taskId]) {
      state.tasks[taskId] = { taskId, status: 'in_progress', agents: {}, startedAt: new Date().toISOString() };
    }
    if (!state.tasks[taskId].agents[agentName]) {
      state.tasks[taskId].agents[agentName] = { name: agentName, status: 'unknown' };
    }
    Object.assign(state.tasks[taskId].agents[agentName], updates);
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  });
}

// --- Signals ---

function setSignal(taskId, signal, value = true) {
  withLock(() => {
    let state;
    try {
      if (fs.existsSync(STATE_FILE)) {
        state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      }
    } catch (e) {}
    if (!state) state = { tasks: {}, signals: {} };

    if (!state.signals[taskId]) state.signals[taskId] = {};
    state.signals[taskId][signal] = value;
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  });
}

function getSignal(taskId, signal) {
  const state = getState();
  return state.signals?.[taskId]?.[signal] || false;
}

function clearSignal(taskId, signal) {
  withLock(() => {
    let state;
    try {
      if (fs.existsSync(STATE_FILE)) {
        state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      }
    } catch (e) {}
    if (!state) state = { tasks: {}, signals: {} };

    if (state.signals?.[taskId]) {
      delete state.signals[taskId][signal];
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    }
  });
}

function clearAllSignals(taskId) {
  withLock(() => {
    let state;
    try {
      if (fs.existsSync(STATE_FILE)) {
        state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      }
    } catch (e) {}
    if (!state) state = { tasks: {}, signals: {} };

    delete state.signals[taskId];
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  });
}

// --- Active Task ---

function getActiveTask() {
  const state = getState();
  const inactiveStatuses = ['completed', 'stopped', 'failed'];

  // Check state file first
  for (const [taskId, task] of Object.entries(state.tasks)) {
    if (!inactiveStatuses.includes(task.status)) {
      return task;
    }
  }

  // Fallback — check queue directories for tasks that exist but aren't in state
  const pathMod = require('path');
  for (const folder of ['in-progress', 'approved']) {
    const dir = pathMod.join(config.paths.taskQueue, folder);
    try {
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
      if (files.length > 0) {
        const data = JSON.parse(fs.readFileSync(pathMod.join(dir, files[0]), 'utf8'));
        const task = {
          taskId: data.taskId || files[0].replace('.json', ''),
          name: data.name || data.taskId || 'Unknown',
          status: folder === 'in-progress' ? 'in_progress' : 'approved',
          agents: {},
          startedAt: data.approvedAt || data.assignedAt || new Date().toISOString(),
        };
        // Also add it to state so next call finds it
        updateTaskState(task.taskId, task);
        return task;
      }
    } catch (e) {}
  }

  return null;
}

// --- Format Status ---

function formatStatus() {
  const state = getState();
  const inactiveStatuses = ['completed', 'stopped', 'failed'];
  const tasks = Object.values(state.tasks).filter(t => !inactiveStatuses.includes(t.status));
  if (tasks.length === 0) return 'No active tasks.';

  // Check if team-lead process is actually running
  let teamLeadRunning = false;
  try {
    const result = require('child_process').execSync(
      'pgrep -f "claude.*Virendra" 2>/dev/null', { encoding: 'utf8' }
    ).trim();
    teamLeadRunning = result.length > 0;
  } catch (e) {}

  let msg = '';
  for (const task of tasks) {
    const signals = state.signals?.[task.taskId] || {};
    const paused = signals.pause ? ' [PAUSED]' : '';
    const stopped = signals.stop ? ' [STOPPED]' : '';

    msg += `${task.name || task.taskId}${paused}${stopped}\n`;

    // Team-lead status
    const tlIcon = teamLeadRunning ? 'running' : 'idle';
    const tlStep = task.teamLeadStep || task.status || 'unknown';
    const tlDetail = task.teamLeadDetail || '';
    msg += `  Virendra (team-lead): ${tlIcon} — ${tlStep}`;
    if (tlDetail) msg += ` (${tlDetail})`;
    msg += '\n';

    // Agents
    const agents = Object.values(task.agents || {});
    if (agents.length > 0) {
      for (const agent of agents) {
        const icon = agent.status === 'completed' ? 'done' :
                     agent.status === 'review' ? 'in review' :
                     agent.status === 'implementing' ? 'coding' :
                     agent.status === 'fixing_review' ? 'fixing review' :
                     agent.status === 'failed' ? 'FAILED' :
                     agent.status === 'spawning' ? 'spawning' :
                     agent.status === 'queued' ? 'queued' : agent.status || 'unknown';
        const pr = agent.pr ? ` -> PR ${agent.pr}` : '';
        const review = agent.reviewRound ? ` (round ${agent.reviewRound}/3)` : '';
        msg += `  ${agent.name}: ${icon}${review}${pr}\n`;
      }
    }

    // Pending instructions
    const instrDir = require('path').join(config.paths.taskQueue, 'instructions', task.taskId);
    let pendingInstr = 0;
    try { pendingInstr = fs.readdirSync(instrDir).length; } catch (e) {}
    if (pendingInstr > 0) {
      msg += `  ${pendingInstr} queued instruction(s) pending\n`;
    }

    msg += '\n';
  }

  // Show completed tasks count
  const completedCount = Object.values(state.tasks).filter(t => inactiveStatuses.includes(t.status)).length;
  if (completedCount > 0) {
    msg += `(${completedCount} completed/stopped task(s) not shown)\n`;
  }

  return msg.trim();
}

module.exports = {
  getState,
  saveState,
  getTaskState,
  updateTaskState,
  updateAgentState,
  setSignal,
  getSignal,
  clearSignal,
  clearAllSignals,
  getActiveTask,
  formatStatus,
};
