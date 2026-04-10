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

// --- Session Ledger ---
// Named by taskId + sanitized task name for human-readable filenames.

function getLedgerPath(taskId) {
  const ledgerDir = path.join(config.paths.taskQueue, 'ledger');

  // Check if a ledger already exists for this taskId (any slug variant)
  try {
    const existing = fs.readdirSync(ledgerDir).find(f => f.startsWith(taskId) && f.endsWith('.md'));
    if (existing) return path.join(ledgerDir, existing);
  } catch (e) {}

  // Build new ledger name from task data
  let ledgerName = taskId;
  try {
    for (const dir of ['approved', 'in-progress', 'pending', 'completed']) {
      const f = path.join(config.paths.taskQueue, dir, `${taskId}.json`);
      if (fs.existsSync(f)) {
        const td = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (td.name) {
          const slug = td.name.replace(/[^a-zA-Z0-9-_ ]/g, '').replace(/\s+/g, '-').substring(0, 60).toLowerCase();
          ledgerName = `${taskId}-${slug}`;
        }
        break;
      }
    }
  } catch (e) {}
  return path.join(ledgerDir, `${ledgerName}.md`);
}

// --- Auto-resume on -p exit ---
// Simple: if agent isn't done or waiting for human, resume it.
// The agent reads its session ledger to know what's already done.

const TERMINAL_STATUSES = new Set(['completed', 'stopped', 'error']);
const HUMAN_BLOCKED_STATUSES = new Set(['waiting_for_input', 'waiting_for_approval', 'waiting_for_credentials']);
const MAX_RESUMES = 20;
const resumeCounts = {}; // { taskId: count }

function maybeAutoResume(taskId, logStream) {
  setTimeout(() => {
    const state = require('./state-manager');
    const taskState = state.getTaskState(taskId);
    const status = taskState?.status || 'unknown';

    // Stop signals
    if (state.getSignal(taskId, 'stop') || state.getSignal(taskId, 'pause')) {
      console.log(`[resume] ${taskId}: signal stop/pause — halted`);
      return;
    }

    // Terminal — done
    if (TERMINAL_STATUSES.has(status)) {
      console.log(`[resume] ${taskId}: status="${status}" — finished`);
      resumeCounts[taskId] = 0;
      return;
    }

    // Waiting for human — don't burn tokens polling
    if (HUMAN_BLOCKED_STATUSES.has(status)) {
      console.log(`[resume] ${taskId}: status="${status}" — waiting for human`);
      return;
    }

    // Safety cap
    const count = (resumeCounts[taskId] || 0) + 1;
    if (count > MAX_RESUMES) {
      console.log(`[resume] ${taskId}: hit ${MAX_RESUMES} resumes — alerting user`);
      const telegram = require('./telegram');
      telegram.sendMessage(`⚠️ Agent for ${taskId} hit ${MAX_RESUMES} auto-resumes. Check /status.`).catch(() => {});
      return;
    }
    resumeCounts[taskId] = count;

    // Build resume prompt with session ledger + conversation log references
    const ledgerPath = getLedgerPath(taskId);
    const convLogPath = path.join(config.paths.taskQueue, 'conversation', `${taskId}.md`);
    let resumeContext = '';
    if (fs.existsSync(ledgerPath)) resumeContext += `\nRead your session ledger: ${ledgerPath} — skip [DONE] items.`;
    if (fs.existsSync(convLogPath)) resumeContext += `\nRead conversation log: ${convLogPath} — check for unprocessed USER messages.`;

    console.log(`[resume] ${taskId}: status="${status}" — auto-resuming (${count}/${MAX_RESUMES})`);
    logStream.write(`[resume] #${count} status=${status}\n`);

    sendToTeamLead(taskId, `Your previous -p call exited. Resume from where you left off.${resumeContext}`);
  }, 5000); // 5s delay
}

// Reset resume count on human interaction
function resetResumeCount(taskId) {
  resumeCounts[taskId] = 0;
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
    // Kill ALL previous claude processes for this session (prevent multiple processes)
    try {
      const { execSync } = require('child_process');
      const pids = execSync(`pgrep -f "${existing.sessionId}" 2>/dev/null`, { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
      for (const pid of pids) {
        try { process.kill(parseInt(pid), 'SIGTERM'); } catch (e) {}
      }
      if (pids.length > 0) console.log(`[agent] Killed ${pids.length} previous process(es) for session ${existing.sessionId}`);
    } catch (e) {} // no processes found

    // RESUME existing session — send follow-up message
    console.log(`[agent] Resuming session ${existing.sessionId} for task ${taskId}`);

    const message = extraContext || 'Continue with the next step. Check ~/.claude/task-queue/instructions/ for any queued instructions from the user.';

    const child = spawn('claude', [
      '-p', message,
      '--resume', existing.sessionId,
      '--dangerously-skip-permissions',
      '--output-format', 'stream-json',
      '--verbose',
    ], {
      detached: true,
      cwd: config.paths.teamLeadCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    console.log(`[agent] Resumed session, PID: ${child.pid}`);
    logStream.write(`[resume] session=${existing.sessionId} msg=${message.substring(0, 80)}...\n`);

    // Ensure state reflects the active task (in case state was cleared)
    const state = require('./state-manager');
    if (!state.getActiveTask() || state.getActiveTask().taskId !== taskId) {
      state.updateTaskState(taskId, { status: 'running', teamLeadDetail: 'Resumed with new message' });
    }

    // Parse stream-json for real-time visibility
    let resumeBuf = '';
    child.stdout.on('data', (data) => {
      resumeBuf += data.toString();
      const lines = resumeBuf.split('\n');
      resumeBuf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.type === 'tool_use') {
            const toolName = evt.tool_name || evt.name || '?';
            const input = evt.input || {};
            let detail = '';
            if (toolName === 'Read') detail = input.file_path || '';
            else if (toolName === 'Grep') detail = `${input.pattern} in ${input.path || '.'}`;
            else if (toolName === 'Glob') detail = input.pattern || '';
            else if (toolName === 'Bash') detail = (input.command || '').substring(0, 120);
            else if (toolName === 'Write' || toolName === 'Edit') detail = input.file_path || '';
            else if (toolName.startsWith('mcp__code-review-graph__')) detail = `${toolName.replace('mcp__code-review-graph__','')}(${JSON.stringify(input).substring(0,80)})`;
            else detail = JSON.stringify(input).substring(0, 100);
            console.log(`[agent:tool] ${toolName}: ${detail}`);
            logStream.write(`[tool] ${toolName}: ${detail}\n`);
          } else if (evt.type === 'text' || evt.type === 'assistant') {
            const text = (evt.text || evt.content || '').substring(0, 200);
            if (text.trim()) logStream.write(`[text] ${text}\n`);
          }
        } catch (e) {
          if (line.trim().length > 5) logStream.write(`[raw] ${line.substring(0, 200)}\n`);
        }
      }
    });
    child.stderr.on('data', (data) => {
      const msg = data.toString().trim();
      if (msg) {
        console.error(`[team-lead:err] ${msg}`);
        logStream.write(`[stderr] ${msg}\n`);
      }
    });
    child.on('exit', (code) => {
      console.log(`[team-lead] Session message completed (code ${code})`);
      logStream.write(`[exit] code=${code}\n`);
      // Don't auto-resume on crash (exit code != 0)
      if (code !== 0) {
        console.log(`[resume] ${taskId}: exit code ${code} — not resuming (crash)`);
        logStream.write(`[resume] skipped — exit code ${code}\n`);
        return;
      }
      maybeAutoResume(taskId, logStream);
    });

    child.unref();
    existing.child = child;
    return child;
  }

  // NEW session — first time for this task
  // Kill any stale claude processes for this task (from previous bot sessions)
  try {
    const { execSync } = require('child_process');
    const pids = execSync(`pgrep -f "claude.*${taskId}" 2>/dev/null`, { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    for (const pid of pids) {
      try { process.kill(parseInt(pid), 'SIGTERM'); } catch (e) {}
    }
    if (pids.length > 0) console.log(`[agent] Killed ${pids.length} stale process(es) for task ${taskId}`);
  } catch (e) {}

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

  const ledgerPath = getLedgerPath(taskId);
  const convLogPath = path.join(config.paths.taskQueue, 'conversation', `${taskId}.md`);

  const prompt = `You are Virendra, the team-lead agent. Your task ID is: ${taskId}.

This is a PERSISTENT SESSION. You will receive follow-up messages via Telegram.

## CONVERSATION LOG — Full Telegram history

Your conversation log is at: ${convLogPath}
This file contains EVERY message between you and the user (Telegram), in order:
  [timestamp] SYSTEM → messages you sent
  [timestamp] USER → messages the user sent
  [timestamp] BUTTON → button presses (Approve, Reject, Edit)

READ THIS FILE on every resume and before processing user input.
The user may have sent MULTIPLE messages while you were processing — check ALL of them.
Process user messages IN ORDER. Do not skip any.
If the user asked a question, ANSWER IT before proceeding with your workflow.

## FIRST ACTION — Read your session ledger

Your session ledger is at: ${ledgerPath}
If it exists, READ IT BEFORE DOING ANYTHING. It lists every action you've already taken.
Do NOT repeat any line marked [DONE]. Start from the first [PENDING] or [NEXT] item.
If it doesn't exist, start fresh from Step 0.

## SESSION LEDGER — You MUST maintain this

After EVERY significant action, append a line to ${ledgerPath}:
  [DONE] <step> — <what you did> — <key output/result>

Examples:
  [DONE] Step 0 — Identified services: order-manager, notification-manager
  [DONE] Step 1 — Downloaded attachments, found entity IDs: FL0000736, FL0000732
  [DONE] Step 4 — Hypothesis: shared mutable template in WhatsappActionHandler.kt
  [DONE] Step 7 — Posted RCA on ClickUp (comment ID: 90160178570733)
  [DONE] Step 9 — Plan v1 sent to Telegram (msg_id: 242), waiting for approval
  [DONE] Step 10 — Apollo spawned, branch: fix/86d2bktqc/whatsapp-handler
  [DONE] Prometheus — Round 1: REQUEST_CHANGES (P0: missing deep copy in error handler)
  [DONE] PR — Created PR #56, task moved to in review

When you're about to do something, check the ledger. If it says [DONE], SKIP IT.
This prevents duplicate RCAs, duplicate plans, duplicate PRs.

The ledger is your source of truth, not your memory. Trust the ledger.

## STATE STATUS — drives auto-resume

When you need human input, set status to a BLOCKING value:
  - "waiting_for_input" — asked a question
  - "waiting_for_approval" — sent plan, waiting for approve/reject
  - "waiting_for_credentials" — need org credentials
When finished: "completed" or "stopped".
All other statuses (investigating, planning, implementing) are NON-BLOCKING.
If your -p call exits with a non-blocking status, you will be auto-resumed in 5 seconds.
Do NOT auto-proceed without approval — if you're waiting for human input, set the blocking status.

## STEP SEQUENCE ENFORCEMENT — CRITICAL

For debug tasks, you MUST follow this exact order. NO SKIPPING.
Step 0.1 (known issues) → Step 0 (services) → Step 0.5 (credentials) → Step 1 (attachments) → Step 2 (ES/API) → Step 3 (logs) → Step 3.5 (activity logs) → EVIDENCE GATE → Step 4 (hypothesis) → Step 5 (code)

BEFORE Step 2: you MUST have production credentials. If not in task remarks, ASK IMMEDIATELY via Telegram. Set status "waiting_for_credentials". Do NOT proceed past Step 1 without them.

BEFORE Step 4: you MUST have queried ES for entity state AND fetched activity logs for all entity IDs. If you don't have this evidence, you CANNOT write a hypothesis or open source code.

When user asks "did you check X?" — that means X was NOT done. Go back and do it. Do NOT say "I'll check" and then ask for credentials you should have resolved at Step 0.5.

## Task details

Read from ~/.claude/task-queue/in-progress/${taskId}.json (or approved/${taskId}.json).
Follow the team-lead skill instructions in the system prompt.
At every step: update ledger + update state + send Telegram update.
Check ~/.claude/task-queue/instructions/${taskId}/ for queued user messages.${contextBlock}${extraContext}`;

  const child = spawn('claude', [
    '-p', prompt,
    '--dangerously-skip-permissions',
    '--session-id', sessionId,
    '--append-system-prompt-file', skillPath,
    '--output-format', 'stream-json',
    '--verbose',
  ], {
    detached: true,
    cwd: config.paths.teamLeadCwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  console.log(`[agent] New session created, PID: ${child.pid}, Session: ${sessionId}`);
  logStream.write(`[new-session] id=${sessionId}\n`);

  // Parse stream-json for real-time visibility of agent actions
  let stdoutBuf = '';
  child.stdout.on('data', (data) => {
    stdoutBuf += data.toString();
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop(); // keep incomplete line in buffer
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const evt = JSON.parse(line);
        // stream-json format: {type:"assistant", message:{content:[{type:"tool_use",name,input}]}}
        if (evt.type === 'assistant' && evt.message?.content) {
          for (const block of evt.message.content) {
            if (block.type === 'tool_use') {
              const toolName = block.name || '?';
              const input = block.input || {};
              let detail = '';
              if (toolName === 'Read') detail = input.file_path || '';
              else if (toolName === 'Grep') detail = `${input.pattern} in ${input.path || '.'}`;
              else if (toolName === 'Glob') detail = input.pattern || '';
              else if (toolName === 'Bash') detail = (input.command || '').substring(0, 120);
              else if (toolName === 'Write' || toolName === 'Edit') detail = input.file_path || '';
              else if (toolName.startsWith('mcp__code-review-graph__')) detail = `${toolName.replace('mcp__code-review-graph__','')}(${JSON.stringify(input).substring(0,80)})`;
              else detail = JSON.stringify(input).substring(0, 100);
              console.log(`[agent:tool] ${toolName}: ${detail}`);
              logStream.write(`[tool] ${toolName}: ${detail}\n`);
            } else if (block.type === 'text' && block.text?.trim()) {
              logStream.write(`[text] ${block.text.substring(0, 200)}\n`);
            }
          }
        } else if (evt.type === 'result') {
          logStream.write(`[result] cost=$${evt.cost_usd || '?'} duration=${evt.duration_ms || '?'}ms turns=${evt.num_turns || '?'}\n`);
        }
      } catch (e) {
        if (line.trim().length > 5) {
          logStream.write(`[raw] ${line.substring(0, 200)}\n`);
        }
      }
    }
  });
  child.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) {
      console.error(`[team-lead:err] ${msg}`);
      logStream.write(`[stderr] ${msg}\n`);
    }
  });
  child.on('exit', (code) => {
    console.log(`[team-lead] Initial message completed (code ${code}). Session ${sessionId} persists.`);
    logStream.write(`[exit] code=${code} (session persists)\n`);
    if (code !== 0) {
      console.log(`[resume] ${taskId}: exit code ${code} — not resuming (crash)`);
      logStream.write(`[resume] skipped — exit code ${code}\n`);
      return;
    }
    maybeAutoResume(taskId, logStream);
  });

  child.unref();

  // Save session info
  taskSessions[taskId] = { sessionId, child, logStream };
  console.log(`[agent] Team lead log: ${logFile}`);

  // Initialize state so /status works immediately (don't rely on agent calling this)
  const state = require('./state-manager');
  const taskFile = path.join(config.paths.taskQueue, 'approved', `${taskId}.json`) ||
                   path.join(config.paths.taskQueue, 'in-progress', `${taskId}.json`);
  let taskName = taskId;
  try {
    const taskData = JSON.parse(fs.readFileSync(
      fs.existsSync(path.join(config.paths.taskQueue, 'approved', `${taskId}.json`))
        ? path.join(config.paths.taskQueue, 'approved', `${taskId}.json`)
        : path.join(config.paths.taskQueue, 'in-progress', `${taskId}.json`),
      'utf8'
    ));
    taskName = taskData.name || taskData.taskName || taskId;
  } catch (e) {}
  state.updateTaskState(taskId, {
    status: 'running',
    name: taskName,
    teamLeadStep: 'Step 0: Starting',
    teamLeadDetail: 'Agent spawned, reading task details...',
    startedAt: new Date().toISOString(),
  });

  return child;
}

// Send a follow-up message to an existing session
function sendToTeamLead(taskId, message) {
  // Reset resume count on human message (fresh budget)
  resetResumeCount(taskId);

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
  // Log the caller stack so we can trace ghost approvals
  const stack = new Error().stack.split('\n').slice(1, 4).map(l => l.trim()).join(' <- ');
  console.log(`[approve] onTaskApproved(${taskId}) called from: ${stack}`);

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
