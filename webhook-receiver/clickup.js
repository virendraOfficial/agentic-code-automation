const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./config');
const { splitTask, parseDependencyGraph } = require('./task-splitter');
const { extractOrgContext, saveOrgContext } = require('./org-context-extractor');
const { detectImpact } = require('./impact-detector');

const API_BASE = 'https://api.clickup.com/api/v2';
const headers = () => ({
  Authorization: config.clickup.apiToken,
  'Content-Type': 'application/json',
});

let webhookId = null;

// --- Webhook Registration ---

async function registerWebhook(ngrokUrl) {
  const endpoint = `${ngrokUrl}/webhook/clickup`;

  // List existing webhooks
  const { data: existing } = await axios.get(
    `${API_BASE}/team/${config.clickup.teamId}/webhook`,
    { headers: headers() }
  );

  // Remove old webhook from this app if exists
  for (const wh of existing.webhooks || []) {
    if (wh.endpoint && wh.endpoint.includes('/webhook/clickup')) {
      console.log(`[clickup] Removing old webhook ${wh.id}`);
      await axios.delete(`${API_BASE}/webhook/${wh.id}`, { headers: headers() });
    }
  }

  // Register new webhook
  const { data } = await axios.post(
    `${API_BASE}/team/${config.clickup.teamId}/webhook`,
    {
      endpoint,
      events: [
        'taskAssigneeUpdated',
        'taskStatusUpdated',
      ],
    },
    { headers: headers() }
  );

  webhookId = data.id;
  console.log(`[clickup] Webhook registered: ${webhookId} -> ${endpoint}`);
  return webhookId;
}

// --- Task Operations ---

async function getTask(taskId) {
  const { data } = await axios.get(
    `${API_BASE}/task/${taskId}`,
    { headers: headers() }
  );
  return data;
}

async function updateTaskStatus(taskId, status) {
  await axios.put(
    `${API_BASE}/task/${taskId}`,
    { status },
    { headers: headers() }
  );
  console.log(`[clickup] Task ${taskId} status -> ${status}`);
}

async function addComment(taskId, commentText) {
  await axios.post(
    `${API_BASE}/task/${taskId}/comment`,
    { comment_text: commentText },
    { headers: headers() }
  );
  console.log(`[clickup] Comment added to ${taskId}`);
}

// --- Task Queue Operations ---

async function saveTaskToQueue(task, folder = 'pending') {
  // Extract org context at intake (before Telegram notification)
  let orgContext = null;
  try {
    orgContext = await extractOrgContext(task);
    saveOrgContext(task.id, orgContext);
    console.log(`[org-context] ${task.id}: org=${orgContext.org?.name || 'unknown'} env=${orgContext.environment} confidence=${orgContext.confidence}`);
  } catch (e) {
    console.warn(`[org-context] Extraction failed for ${task.id}:`, e.message);
  }

  // Pre-compute impact using cached skill files (no Claude, <50ms)
  let preComputedImpact = null;
  try {
    const { getCache } = require('./context-cache');
    const fullText = `${task.name || ''} ${task.description || task.text_content || ''}`;
    const registryEntry = getCache('registry.json');
    const kwMapEntry = getCache('keyword-to-service-map.md');
    const depGraphEntry = getCache('dependency-graph.md');
    preComputedImpact = detectImpact(
      fullText,
      registryEntry?.content || '{}',
      kwMapEntry?.content || '',
      depGraphEntry?.content || ''
    );
    console.log(`[impact] ${task.id}: type=${preComputedImpact.taskType} services=${preComputedImpact.directServices.join(',')} waves=${preComputedImpact.waves.length}`);
  } catch (e) {
    console.warn(`[impact] Detection failed for ${task.id}:`, e.message);
  }

  // Detect task type from title (fallback, also used for queue routing)
  const titleLower = (task.name || '').toLowerCase();
  const detectedType = preComputedImpact?.taskType === 'bug' ? 'debug'
    : preComputedImpact?.taskType || (
      /\b(hotfix|p0|urgent|production down)\b/.test(titleLower) ? 'hotfix'
      : /\b(bug|fix|issue|not working|not triggered|broken|failing|error|missing|null)\b/.test(titleLower) ? 'debug'
      : /\b(refactor|cleanup|optimize|migrate|performance)\b/.test(titleLower) ? 'refactor'
      : 'feature'
    );

  const filePath = path.join(config.paths.taskQueue, folder, `${task.id}.json`);
  const payload = {
    taskId: task.id,
    name: task.name,
    list: task.list?.name || 'N/A',
    url: task.url,
    creator: task.creator?.username || 'Unknown',
    assignedAt: new Date().toISOString(),
    approvedAt: folder === 'approved' ? new Date().toISOString() : null,
    status: folder,
    description: task.description || '',
    text_content: task.text_content || '',
    detectedType,
    orgContext,
    preComputedImpact,
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2));
  console.log(`[queue] Task ${task.id} saved to ${folder}/ (type=${detectedType})`);
  return payload;
}

function moveTask(taskId, fromFolder, toFolder) {
  const from = path.join(config.paths.taskQueue, fromFolder, `${taskId}.json`);
  const to = path.join(config.paths.taskQueue, toFolder, `${taskId}.json`);

  if (!fs.existsSync(from)) {
    console.log(`[queue] Task ${taskId} not found in ${fromFolder}/`);
    return false;
  }

  const data = JSON.parse(fs.readFileSync(from, 'utf8'));
  data.status = toFolder;
  if (toFolder === 'approved') data.approvedAt = new Date().toISOString();

  fs.writeFileSync(to, JSON.stringify(data, null, 2));
  fs.unlinkSync(from);
  console.log(`[queue] Task ${taskId} moved: ${fromFolder}/ -> ${toFolder}/`);
  return true;
}

// --- Agent Spawning (Session-based) ---

// Track active session IDs per task
const taskSessions = {}; // { taskId: { sessionId, child, logStream } }

function generateSessionId() {
  // UUID v4
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function spawnTeamLead(taskId, extraContext = '') {
  const skillPath = path.join(process.env.HOME, '.claude/plugins/skills/team-lead/skill.md');
  const contextPath = path.join(config.paths.taskQueue, 'context', `${taskId}.json`);
  const logFile = `/tmp/team-lead-${taskId}.log`;
  const logStream = fs.createWriteStream(logFile, { flags: 'a' });

  // Check if we already have a session for this task
  const existing = taskSessions[taskId];
  const hasSession = existing && existing.sessionId;

  if (hasSession) {
    // RESUME existing session — send follow-up message
    console.log(`[agent] Resuming session ${existing.sessionId} for task ${taskId}`);

    const message = extraContext || 'Continue with the next step. Check ~/.claude/task-queue/instructions/ for any queued instructions from the user.';

    const child = spawn('claude', [
      '-p', message,
      '--resume', existing.sessionId,
      '--dangerously-skip-permissions',
    ], {
      detached: true,
      cwd: config.paths.teamLeadCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    console.log(`[agent] Resumed session, PID: ${child.pid}`);
    logStream.write(`[resume] session=${existing.sessionId} msg=${message.substring(0, 80)}...\n`);

    child.stdout.on('data', (data) => {
      const msg = data.toString().trim();
      console.log(`[team-lead] ${msg}`);
      logStream.write(`[stdout] ${msg}\n`);
    });
    child.stderr.on('data', (data) => {
      const msg = data.toString().trim();
      console.error(`[team-lead:err] ${msg}`);
      logStream.write(`[stderr] ${msg}\n`);
    });
    child.on('exit', (code) => {
      console.log(`[team-lead] Session message completed (code ${code})`);
      logStream.write(`[exit] code=${code}\n`);
      // Session persists — don't clear taskSessions[taskId]
    });

    child.unref();
    existing.child = child;
    return child;
  }

  // NEW session — first time for this task
  const sessionId = generateSessionId();
  console.log(`[agent] Creating NEW session ${sessionId} for task ${taskId}`);

  // Load saved context
  let contextBlock = '';
  if (fs.existsSync(contextPath)) {
    try {
      const ctx = fs.readFileSync(contextPath, 'utf8');
      contextBlock = `\n\nPREVIOUS CONTEXT (from earlier sessions — read this FIRST, skip completed steps, resume from currentStep):\n${ctx}\n`;
      console.log(`[agent] Loaded context from ${contextPath}`);
    } catch (e) {
      console.log(`[agent] Failed to read context: ${e.message}`);
    }
  }

  const prompt = `You are Virendra, the team-lead agent. Your task ID is: ${taskId}.

This is a PERSISTENT SESSION. You will receive follow-up messages from the user via Telegram. Each message continues this conversation — you retain full context from previous messages.

CRITICAL FIRST ACTION: Send a Telegram notification that you have started:
curl -s -X POST http://localhost:3050/api/telegram/notify -H "Content-Type: application/json" -d '{"text": "Virendra started on task ${taskId}. Reading task details..."}'

Then check for saved context at ~/.claude/task-queue/context/${taskId}.json — if it exists, READ IT FIRST, skip completed steps, and resume from the saved currentStep. If no context, start fresh from Step 1.

Read the task from ~/.claude/task-queue/in-progress/${taskId}.json (or approved/${taskId}.json).
Follow the team-lead skill instructions in the system prompt exactly.
At EVERY step transition: send Telegram update + save context + update state + post ClickUp comment.
Also check ~/.claude/task-queue/instructions/${taskId}/ for queued user instructions at every step.${contextBlock}${extraContext}`;

  const child = spawn('claude', [
    '-p', prompt,
    '--dangerously-skip-permissions',
    '--session-id', sessionId,
    '--append-system-prompt-file', skillPath,
  ], {
    detached: true,
    cwd: config.paths.teamLeadCwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  console.log(`[agent] New session created, PID: ${child.pid}, Session: ${sessionId}`);
  logStream.write(`[new-session] id=${sessionId}\n`);

  child.stdout.on('data', (data) => {
    const msg = data.toString().trim();
    console.log(`[team-lead] ${msg}`);
    logStream.write(`[stdout] ${msg}\n`);
  });
  child.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    console.error(`[team-lead:err] ${msg}`);
    logStream.write(`[stderr] ${msg}\n`);
  });
  child.on('exit', (code) => {
    console.log(`[team-lead] Initial message completed (code ${code}). Session ${sessionId} persists.`);
    logStream.write(`[exit] code=${code} (session persists)\n`);
  });

  child.unref();

  // Save session info
  taskSessions[taskId] = { sessionId, child, logStream };
  console.log(`[agent] Team lead log: ${logFile}`);

  return child;
}

// Send a follow-up message to an existing session
function sendToTeamLead(taskId, message) {
  const session = taskSessions[taskId];
  if (!session || !session.sessionId) {
    console.log(`[agent] No session for ${taskId}, creating new one`);
    return spawnTeamLead(taskId, message);
  }
  return spawnTeamLead(taskId, message); // will use --resume path
}

// Check if team-lead has an active session
function hasActiveSession(taskId) {
  return !!taskSessions[taskId]?.sessionId;
}

// Get session ID for a task
function getSessionId(taskId) {
  return taskSessions[taskId]?.sessionId || null;
}

// Clear session (on /stop or task completion)
function clearSession(taskId) {
  delete taskSessions[taskId];
}

// --- Task Queue & Sequential Execution ---

let activeTaskId = null;
const waitingQueue = []; // taskIds waiting to be processed

function isTeamLeadRunning() {
  if (!activeTaskId) return false;
  try {
    const result = require('child_process').execSync(
      `pgrep -f "claude.*Virendra.*${activeTaskId}" 2>/dev/null`, { encoding: 'utf8' }
    ).trim();
    return result.length > 0;
  } catch (e) {
    return false;
  }
}

function processNextInQueue() {
  if (waitingQueue.length === 0) {
    activeTaskId = null;
    console.log('[queue] No more tasks in waiting queue');
    return;
  }

  const nextTaskId = waitingQueue.shift();
  console.log(`[queue] Dequeuing task ${nextTaskId} (${waitingQueue.length} remaining)`);
  startTask(nextTaskId);
}

// Save dependency-wave sub-tasks to approved/ with dependsOn fields
function enqueueWaves(taskId, waves) {
  for (const wave of waves) {
    for (const subtask of wave.subtasks) {
      const waveFile = path.join(config.paths.taskQueue, 'approved', `${taskId}-w${wave.waveNum}-${subtask.service}.json`);
      const payload = {
        taskId,
        waveNum: wave.waveNum,
        service: subtask.service,
        agent: subtask.agent,
        scope: subtask.scope,
        parallel: subtask.parallel !== false,
        dependsOn: wave.waveNum > 1 ? `wave-${wave.waveNum - 1}` : null,
        maxParallel: wave.maxParallel,
        savedAt: new Date().toISOString(),
      };
      fs.writeFileSync(waveFile, JSON.stringify(payload, null, 2));
      console.log(`[queue] Wave ${wave.waveNum} subtask saved: ${subtask.agent} → ${subtask.service}`);
    }
  }
}

async function startTask(taskId) {
  activeTaskId = taskId;

  // Initialize metrics collector for this task
  const metrics = require('./metrics-collector');
  const mc = metrics.getOrCreate(taskId);
  mc.setPhase('start');

  try {
    await updateTaskStatus(taskId, 'in progress');
  } catch (err) {
    console.log(`[clickup] Could not update status: ${err.message} — continuing anyway`);
  }

  // Check context for affectedServices — if 4+, split into waves
  const contextPath = path.join(config.paths.taskQueue, 'context', `${taskId}.json`);
  if (fs.existsSync(contextPath)) {
    try {
      const ctx = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
      const affected = ctx.affectedServices || [];
      if (affected.length >= 4) {
        const graphPath = path.join(process.env.HOME, '.claude/plugins/skills/team-lead/services-map/dependency-graph.md');
        const depGraph = parseDependencyGraph(graphPath);
        const taskData = { taskId, name: ctx.taskDetails?.name || taskId, subtasks: [] };
        const result = splitTask(taskData, affected, depGraph);
        if (result.split) {
          console.log(`[task-splitter] Task ${taskId} split into ${result.waves.length} waves, ${result.totalAgents} agents`);
          enqueueWaves(taskId, result.waves);
          mc.setPhase('task_split');
        }
      }
    } catch (e) {
      console.log(`[task-splitter] Could not check context for splitting: ${e.message}`);
    }
  }

  const child = spawnTeamLead(taskId);

  // When team-lead exits, process next queued task + trigger evolution
  child.on('exit', (code) => {
    console.log(`[queue] Team lead for ${taskId} exited (code ${code}). Checking queue...`);

    // Complete metrics
    const mc = metrics.get(taskId);
    if (mc) {
      mc.setPhase('completed');
      mc.complete();
      metrics.remove(taskId);
    }

    // If exit code 0, try evolution processing
    if (code === 0) {
      spawnEvolutionProcessor(taskId);
    }

    // Small delay to let cleanup happen
    setTimeout(() => {
      if (activeTaskId === taskId) {
        processNextInQueue();
      }
    }, 3000);
  });
}

// --- Evolution Processing (post-task) ---

function spawnEvolutionProcessor(taskId) {
  const completedPath = path.join(config.paths.taskQueue, 'completed', `${taskId}.json`);

  // Only run if task actually moved to completed/
  if (!fs.existsSync(completedPath)) {
    console.log(`[evolution] Task ${taskId} not in completed/ — skipping evolution`);
    return;
  }

  console.log(`[evolution] Spawning evolution processor for ${taskId}`);

  const evolutionDir = path.join(process.env.HOME, '.claude/plugins/skills/team-lead/evolution');
  const activityPath = path.join(config.paths.taskQueue, 'activity', `virendra-${taskId}.md`);
  const contextPath = path.join(config.paths.taskQueue, 'context', `${taskId}.json`);

  const prompt = `You are the Evolution Processor. A task just completed successfully.

Task ID: ${taskId}
Activity log: ${activityPath}
Context: ${contextPath}
Completed task: ${completedPath}

Your job:
1. Read the activity log and context file
2. Extract learnings: what worked, what failed, patterns found, review issues
3. Prepend a new entry to ${evolutionDir}/log.md following the existing format
4. If any new recurring pattern (3+ occurrences) is found, add it to ~/.claude/plugins/skills/team-lead/pattern-library.md
5. Add a row to ~/.claude/plugins/skills/team-lead/memory/structured-evolution-index.md

Be concise. Only add genuinely useful learnings. Do NOT add fluff.`;

  const child = spawn('claude', [
    '-p', prompt,
    '--dangerously-skip-permissions',
  ], {
    detached: true,
    cwd: config.paths.teamLeadCwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  child.stdout.on('data', (d) => console.log(`[evolution] ${d.toString().trim()}`));
  child.stderr.on('data', (d) => console.error(`[evolution:err] ${d.toString().trim()}`));
  child.on('exit', (code) => console.log(`[evolution] Done (code ${code})`));
  child.unref();

  return child;
}

// --- Approval Flow ---

async function onTaskApproved(taskId) {
  // Move in queue
  moveTask(taskId, 'pending', 'approved');

  // Check if another task is already running
  if (activeTaskId && isTeamLeadRunning()) {
    // Queue this task
    waitingQueue.push(taskId);
    console.log(`[queue] Task ${taskId} queued (position ${waitingQueue.length}). Active: ${activeTaskId}`);

    // Notify via Telegram
    const telegram = require('./telegram');
    const taskFile = path.join(config.paths.taskQueue, 'approved', `${taskId}.json`);
    let taskName = taskId;
    if (fs.existsSync(taskFile)) {
      try { taskName = JSON.parse(fs.readFileSync(taskFile, 'utf8')).name || taskId; } catch (e) {}
    }
    await telegram.sendMessage(
      `⏳ *Queued:* ${taskName}\nPosition: ${waitingQueue.length}\nWaiting for: ${activeTaskId} to complete`
    );

    try {
      await updateTaskStatus(taskId, 'to do');
      await addComment(taskId, `⏳ Task queued (position ${waitingQueue.length}). Waiting for active task to complete.`);
    } catch (err) {
      console.log(`[clickup] Could not update queued task: ${err.message}`);
    }

    return;
  }

  // No active task — start immediately
  await startTask(taskId);
}

async function rejectTask(taskId) {
  // Remove from queue
  const filePath = path.join(config.paths.taskQueue, 'pending', `${taskId}.json`);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);

  // Update ClickUp
  try {
    await updateTaskStatus(taskId, 'to do');
  } catch (err) {
    console.log(`[clickup] Could not update status: ${err.message}`);
  }
  await addComment(taskId, 'Task rejected via Virendra Agent Bot — needs more details.');
}

// --- Webhook Event Handler ---

function isAssignedToMe(event) {
  const userId = config.clickup.userId;
  for (const item of event.history_items || []) {
    // ClickUp sends field: "assignee_add" with after.id = the added user
    if (item.field === 'assignee_add' && item.after?.id?.toString() === userId) {
      return true;
    }
  }
  return false;
}

function isStatusApproved(event) {
  const after = event.history_items?.[0]?.after?.status;
  return after?.toLowerCase() === 'approved';
}

module.exports = {
  registerWebhook,
  getTask,
  updateTaskStatus,
  addComment,
  saveTaskToQueue,
  moveTask,
  spawnTeamLead,
  sendToTeamLead,
  hasActiveSession,
  getSessionId,
  clearSession,
  onTaskApproved,
  rejectTask,
  isAssignedToMe,
  isStatusApproved,
  enqueueWaves,
  getActiveTaskId: () => activeTaskId,
  getWaitingQueue: () => [...waitingQueue],
  processNextInQueue,
};
