const express = require('express');
const path = require('path');
const { spawn } = require('child_process');
const axios = require('axios');
const config = require('./config');
const telegram = require('./telegram');
const clickup = require('./clickup');
const { withRetry } = require('./retry');
const credentials = require('./credentials-manager');
const { loadCache, registerCacheRoutes } = require('./context-cache');
const { registerStreamRoutes } = require('./stream-server');
const { registerFeedbackRoutes } = require('./feedback-engine');

const app = express();
app.use(express.json());

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// ClickUp webhook endpoint
app.post('/webhook/clickup', async (req, res) => {
  // ClickUp sends a verification request on webhook creation
  if (req.body.event === 'test') {
    console.log('[webhook] ClickUp verification ping received');
    return res.status(200).json({ success: true });
  }

  const event = req.body;
  const taskId = event.task_id;

  if (!taskId) {
    return res.status(200).json({ skipped: true, reason: 'no task_id' });
  }

  console.log(`[webhook] Event: ${event.event} for task ${taskId}`);

  try {
    // Handle task assignment
    if (event.event === 'taskAssigneeUpdated') {
      if (clickup.isAssignedToMe(event)) {
        // Skip if agent already running for this task (prevents duplicate spawns on re-assignment)
        if (clickup.hasActiveSession(taskId)) {
          console.log(`[webhook] Task ${taskId} assigned to me — agent already running, skipping`);
          return res.status(200).json({ success: true, skipped: 'agent_already_running' });
        }

        console.log(`[webhook] Task ${taskId} assigned to me`);

        // Fetch full task details (with retry)
        const task = await withRetry(() => clickup.getTask(taskId), { label: `getTask(${taskId})` });

        // Save to pending queue
        const savedTask = clickup.saveTaskToQueue(task, 'pending');

        // Notify via Telegram (with retry)
        await withRetry(() => telegram.notifyTaskAssigned({
          id: taskId,
          name: task.name,
          list: task.list?.name,
          creator: task.creator?.username,
          description: task.text_content || task.description || '',
          url: task.url,
          detectedServices: savedTask.preComputedImpact?.directServices || [],
          detectedType: savedTask.detectedType || null,
        }), { label: `telegram.notifyTaskAssigned(${taskId})` });
      }
    }

    // Handle status change to "approved" (from ClickUp directly, not from Telegram)
    if (event.event === 'taskStatusUpdated') {
      if (clickup.isStatusApproved(event)) {
        const pendingPath = `${config.paths.taskQueue}/pending/${taskId}.json`;
        const fs = require('fs');

        // Only process if task is in our pending queue (avoid duplicate processing from Telegram approval)
        if (fs.existsSync(pendingPath)) {
          console.log(`[webhook] Task ${taskId} approved via ClickUp status change`);
          await clickup.onTaskApproved(taskId);
          await withRetry(() => telegram.sendMessage(`Task ${taskId} approved via ClickUp. Team lead spawned.`), { label: `telegram.notify(approved ${taskId})` });
        }
      }
    }

    res.status(200).json({ success: true });
  } catch (error) {
    console.error(`[webhook] Error processing event:`, error.message);
    res.status(200).json({ success: false, error: error.message });
  }
});

// --- Telegram Gateway API (for team-lead to send messages and wait for responses) ---

// POST /api/telegram/send — send a message, return message_id
app.post('/api/telegram/send', async (req, res) => {
  try {
    const { text, reply_markup } = req.body;
    const msg = await withRetry(() => telegram.sendMessage(text, { reply_markup }), { label: 'telegram.send' });
    console.log(`[api] Telegram message sent, id=${msg.message_id}`);
    res.json({ ok: true, message_id: msg.message_id });
  } catch (err) {
    console.error(`[api] Send failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/telegram/response/:messageId — poll for callback/reply response
app.get('/api/telegram/response/:messageId', (req, res) => {
  const fs = require('fs');
  const filePath = path.join(config.paths.taskQueue, 'telegram-responses', `${req.params.messageId}.json`);
  if (fs.existsSync(filePath)) {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    res.json({ ok: true, response: data });
  } else {
    res.json({ ok: false, waiting: true });
  }
});

// POST /api/telegram/ask-branch — send branch question, return message_id for polling
app.post('/api/telegram/ask-branch', async (req, res) => {
  try {
    const { services } = req.body; // array of service names missing branches
    const serviceList = services.map(s => `• ${s} — ?`).join('\n');
    const text = `*Base branch missing for:*\n${serviceList}\n\nReply with branch names (e.g. "service1: main, service2: feat/xyz") or tap Use main for all`;
    const reply_markup = {
      inline_keyboard: [[
        { text: 'Use main for all', callback_data: `branch_main_all` },
      ]],
    };
    const msg = await telegram.sendMessage(text, { reply_markup });

    // Set pending reply context so text replies are captured
    telegram.setPendingReply({
      messageId: msg.message_id,
      action: 'branch_custom',
      taskId: services.join(','),
    });

    console.log(`[api] Branch question sent, id=${msg.message_id}`);
    res.json({ ok: true, message_id: msg.message_id });
  } catch (err) {
    console.error(`[api] Ask-branch failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/telegram/send-plan — send plan for approval, return message_id
app.post('/api/telegram/send-plan', async (req, res) => {
  try {
    const { taskId, taskName, planSummary } = req.body;
    const msg = await telegram.sendPlanForApproval(taskId, taskName, planSummary);
    console.log(`[api] Plan sent for approval, id=${msg.message_id}`);
    res.json({ ok: true, message_id: msg.message_id });
  } catch (err) {
    console.error(`[api] Send-plan failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/clickup/comment — post comment on ClickUp task
app.post('/api/clickup/comment', async (req, res) => {
  try {
    const { taskId, comment } = req.body;
    await withRetry(() => clickup.addComment(taskId, comment), { label: `clickup.comment(${taskId})` });
    res.json({ ok: true });
  } catch (err) {
    console.error(`[api] ClickUp comment failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/respawn — respawn team-lead with optional extra context
app.post('/api/respawn', (req, res) => {
  const { taskId, extraContext } = req.body;
  if (!taskId) return res.status(400).json({ ok: false, error: 'taskId required' });
  clickup.spawnTeamLead(taskId, extraContext || '');
  res.json({ ok: true, message: `Team lead respawned for ${taskId}` });
});

// POST /api/clickup/status — update ClickUp task status
app.post('/api/clickup/status', async (req, res) => {
  try {
    const { taskId, status } = req.body;
    await withRetry(() => clickup.updateTaskStatus(taskId, status), { label: `clickup.status(${taskId})` });
    res.json({ ok: true });
  } catch (err) {
    console.error(`[api] ClickUp status update failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/telegram/notify — fire-and-forget notification
app.post('/api/telegram/notify', async (req, res) => {
  try {
    const { text, reply_markup } = req.body;
    await withRetry(() => telegram.sendMessage(text, { reply_markup }), { label: 'telegram.notify' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- State API (for team-lead to read/write shared state) ---

const state = require('./state-manager');

// POST /api/state/task — update task state
app.post('/api/state/task', (req, res) => {
  const { taskId, ...updates } = req.body;
  const result = state.updateTaskState(taskId, updates);
  res.json({ ok: true, task: result });
});

// POST /api/state/agent — update agent state
app.post('/api/state/agent', (req, res) => {
  const { taskId, agentName, ...updates } = req.body;
  state.updateAgentState(taskId, agentName, updates);
  res.json({ ok: true });
});

// GET /api/state/signal/:taskId/:signal — check for control signals
app.get('/api/state/signal/:taskId/:signal', (req, res) => {
  const value = state.getSignal(req.params.taskId, req.params.signal);
  res.json({ ok: true, signal: req.params.signal, active: value });
});

// GET /api/state/signals/:taskId — get all signals for a task
app.get('/api/state/signals/:taskId', (req, res) => {
  const s = state.getState();
  res.json({ ok: true, signals: s.signals?.[req.params.taskId] || {} });
});

// GET /api/state — get full state
app.get('/api/state', (req, res) => {
  res.json({ ok: true, state: state.getState() });
});

// --- Metrics API (for team-lead to update task metrics via HTTP) ---

const metrics = require('./metrics-collector');

// POST /api/metrics/phase — update current phase
app.post('/api/metrics/phase', (req, res) => {
  const { taskId, phase } = req.body;
  if (!taskId || !phase) return res.status(400).json({ ok: false, error: 'taskId and phase required' });
  const mc = metrics.getOrCreate(taskId);
  mc.setPhase(phase);
  res.json({ ok: true });
});

// POST /api/metrics/agent — register an agent
app.post('/api/metrics/agent', (req, res) => {
  const { taskId, agent } = req.body;
  if (!taskId || !agent) return res.status(400).json({ ok: false, error: 'taskId and agent required' });
  const mc = metrics.getOrCreate(taskId);
  mc.addAgent(agent);
  res.json({ ok: true });
});

// POST /api/metrics/complete — finalize metrics for a task
app.post('/api/metrics/complete', (req, res) => {
  const { taskId, verdict, type, services, prs } = req.body;
  if (!taskId) return res.status(400).json({ ok: false, error: 'taskId required' });
  const mc = metrics.get(taskId);
  if (!mc) return res.status(404).json({ ok: false, error: 'No metrics collector for this task' });
  if (verdict) mc.setVerdict(verdict);
  if (type) mc.setType(type);
  if (services) mc.setServices(services);
  if (prs) prs.forEach(pr => mc.addPR(pr));
  const data = mc.complete();
  metrics.remove(taskId);
  res.json({ ok: true, metrics: data });
});

// POST /api/metrics/issue — record a review issue
app.post('/api/metrics/issue', (req, res) => {
  const { taskId, severity } = req.body;
  if (!taskId || !severity) return res.status(400).json({ ok: false, error: 'taskId and severity required' });
  const mc = metrics.get(taskId);
  if (!mc) return res.status(404).json({ ok: false, error: 'No metrics collector' });
  mc.addIssue(severity);
  res.json({ ok: true });
});

// POST /api/metrics/prometheus — record a prometheus review round
app.post('/api/metrics/prometheus', (req, res) => {
  const { taskId } = req.body;
  if (!taskId) return res.status(400).json({ ok: false, error: 'taskId required' });
  const mc = metrics.get(taskId);
  if (!mc) return res.status(404).json({ ok: false, error: 'No metrics collector' });
  mc.addPrometheusRound();
  res.json({ ok: true });
});

// --- Plan Store API ---

const planStore = require('./plan-store');

// POST /api/plan/save — save a versioned plan
app.post('/api/plan/save', (req, res) => {
  const { taskId, planText } = req.body;
  if (!taskId || !planText) return res.status(400).json({ ok: false, error: 'taskId and planText required' });
  const version = planStore.savePlan(taskId, planText);
  console.log(`[api] Plan v${version} saved for ${taskId}`);
  res.json({ ok: true, version });
});

// GET /api/plan/:taskId — get all plan versions
app.get('/api/plan/:taskId', (req, res) => {
  const plans = planStore.getPlans(req.params.taskId);
  res.json({ ok: true, plans });
});

// --- Credentials API ---

// GET /api/credentials/:orgName — return decrypted credentials
app.get('/api/credentials/:orgName', (req, res) => {
  try {
    const cred = credentials.getCredential(req.params.orgName);
    if (!cred) {
      return res.status(404).json({ ok: false, error: `No credentials for ${req.params.orgName}` });
    }
    res.json({ ok: true, credential: cred });
  } catch (err) {
    console.error(`[api] Credential fetch failed: ${err.message}`);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/instructions/:taskId — read and clear pending instructions
app.get('/api/instructions/:taskId', (req, res) => {
  const fs = require('fs');
  const instructionsDir = path.join(config.paths.taskQueue, 'instructions', req.params.taskId);
  if (!fs.existsSync(instructionsDir)) {
    return res.json({ ok: true, instructions: [] });
  }

  const files = fs.readdirSync(instructionsDir).sort();
  const instructions = [];
  for (const file of files) {
    const filePath = path.join(instructionsDir, file);
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      instructions.push(data);
      fs.unlinkSync(filePath); // clear after reading
    } catch (e) {}
  }

  res.json({ ok: true, instructions });
});

// --- Test runner API ---

require('./test-runner').registerTestRoutes(app);

// --- GitHub webhook listener ---

require('./github-listener').registerGitHubRoutes(app);
require('./org-context-extractor').registerOrgContextRoutes(app);
registerCacheRoutes(app);
registerStreamRoutes(app);
registerFeedbackRoutes(app);
require('./schema-discoverer').registerSchemaDiscoveryRoutes(app);

// POST /api/telegram/ask-clarification — structured clarification request
app.post('/api/telegram/ask-clarification', async (req, res) => {
  try {
    const { taskId, questions } = req.body;
    if (!taskId || !questions) return res.status(400).json({ ok: false, error: 'taskId and questions required' });
    const questionText = questions.map((q, i) => `${i + 1}. ${q}`).join('\n');
    const text = `Clarification needed for ${taskId}\n\n${questionText}\n\nReply with answers.`;
    const msg = await telegram.sendMessage(text);
    const clarificationId = `clarify-${taskId}-${Date.now()}`;
    const fs = require('fs');
    fs.writeFileSync(
      path.join(config.paths.taskQueue, 'telegram-responses', `${clarificationId}.json`),
      JSON.stringify({ status: 'pending', questions, sentMsgId: msg.message_id, taskId })
    );
    telegram.setPendingReply({ messageId: msg.message_id, action: 'clarification', taskId });
    res.json({ ok: true, clarificationId, messageId: msg.message_id });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- ngrok detection (started externally by start.sh) ---

async function detectNgrok() {
  const { data } = await axios.get('http://localhost:4040/api/tunnels');
  const tunnel = data.tunnels.find(t => t.proto === 'https') || data.tunnels[0];
  if (tunnel) return tunnel.public_url;
  throw new Error('No ngrok tunnels found');
}

// --- Startup ---

// Global unhandled error handlers — prevent crashes from Telegram polling errors
process.on('uncaughtException', (err) => {
  console.error(`[uncaught] ${err.message}`);
});
process.on('unhandledRejection', (err) => {
  console.error(`[unhandled] ${err.message || err}`);
});

async function start() {
  // 0. Run cleanup on startup + every 6 hours
  const { cleanup } = require('./cleanup');
  const removed = cleanup();
  if (removed > 0) console.log(`[cleanup] Removed ${removed} stale files (retention: 2 days)`);
  setInterval(() => {
    const r = cleanup();
    if (r > 0) console.log(`[cleanup] Removed ${r} stale files`);
  }, 6 * 60 * 60 * 1000);

  // 0.25. Ensure ledger + conversation directories exist
  const fs = require('fs');
  const ledgerDir = path.join(config.paths.taskQueue, 'ledger');
  const convDir = path.join(config.paths.taskQueue, 'conversation');
  if (!fs.existsSync(ledgerDir)) fs.mkdirSync(ledgerDir, { recursive: true });
  if (!fs.existsSync(convDir)) fs.mkdirSync(convDir, { recursive: true });

  // 0.5. Load skill file cache
  loadCache();

  // 1. Start Express server
  app.listen(config.server.port, () => {
    console.log(`[server] Listening on port ${config.server.port}`);
  });

  // 2. Initialize Telegram bot
  telegram.init();

  // 3. Detect ngrok tunnel (started by start.sh)
  try {
    const url = await detectNgrok();
    console.log(`[ngrok] Tunnel detected: ${url}`);

    // 4. Register ClickUp webhook with ngrok URL
    await clickup.registerWebhook(url);

    // 5. Notify on Telegram
    await telegram.sendMessage(`Agni Code Bot online.\nWebhook: ${url}/webhook/clickup`);
    console.log('[startup] Ready. Waiting for ClickUp events...');
  } catch (err) {
    console.error(`[ngrok] Failed: ${err.message}`);
    console.log('[startup] Running without ngrok — webhook will not receive external events');
    console.log(`[startup] Local server: http://localhost:${config.server.port}`);
  }
}

start().catch(err => {
  console.error('[startup] Fatal error:', err);
  process.exit(1);
});
