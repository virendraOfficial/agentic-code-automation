'use strict';
const fs = require('fs');
const path = require('path');

const STREAMS_DIR = path.join(process.env.HOME, '.claude/task-queue/streams');

// In-memory SSE clients: { `${agent}:${taskId}`: [res1, res2, ...] }
const sseClients = {};

// Ensure streams dir exists
function ensureStreamDir(taskId) {
  const dir = path.join(STREAMS_DIR, taskId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Append event to JSONL file: ~/.claude/task-queue/streams/<taskId>/<agentName>.jsonl
 */
function appendEvent(agentName, taskId, event) {
  const dir = ensureStreamDir(taskId);
  const filePath = path.join(dir, `${agentName}.jsonl`);
  const entry = {
    ts: Date.now(),
    agent: agentName,
    taskId,
    ...event,
  };
  fs.appendFileSync(filePath, JSON.stringify(entry) + '\n');
  return entry;
}

/**
 * Broadcast event to all connected SSE clients for this agent+task
 */
function broadcastEvent(agentName, taskId, event) {
  const key = `${agentName}:${taskId}`;
  const clients = sseClients[key] || [];
  const data = JSON.stringify(event);

  for (let i = clients.length - 1; i >= 0; i--) {
    try {
      clients[i].write(`data: ${data}\n\n`);
    } catch (e) {
      clients.splice(i, 1); // remove dead client
    }
  }

  // Also broadcast to wildcard listeners (*:taskId)
  const wildKey = `*:${taskId}`;
  const wildClients = sseClients[wildKey] || [];
  for (let i = wildClients.length - 1; i >= 0; i--) {
    try {
      wildClients[i].write(`data: ${data}\n\n`);
    } catch (e) {
      wildClients.splice(i, 1);
    }
  }
}

/**
 * Get recent events for a task (across all agents)
 */
function getRecentEvents(taskId, limit = 50) {
  const dir = path.join(STREAMS_DIR, taskId);
  if (!fs.existsSync(dir)) return [];

  const events = [];
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').filter(Boolean);
    for (const line of lines) {
      try { events.push(JSON.parse(line)); } catch (e) {}
    }
  }

  events.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return events.slice(0, limit);
}

/**
 * Get event history for a specific agent+task
 */
function getAgentHistory(agentName, taskId, limit = 200) {
  const filePath = path.join(STREAMS_DIR, taskId, `${agentName}.jsonl`);
  if (!fs.existsSync(filePath)) return [];

  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
  const events = [];
  for (const line of lines) {
    try { events.push(JSON.parse(line)); } catch (e) {}
  }
  return events.slice(-limit);
}

function registerStreamRoutes(app) {
  // GET /api/stream/:agent/:taskId — SSE endpoint
  app.get('/api/stream/:agent/:taskId', (req, res) => {
    const { agent, taskId } = req.params;
    const key = `${agent}:${taskId}`;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'connected', agent, taskId })}\n\n`);

    if (!sseClients[key]) sseClients[key] = [];
    sseClients[key].push(res);

    req.on('close', () => {
      const idx = (sseClients[key] || []).indexOf(res);
      if (idx !== -1) sseClients[key].splice(idx, 1);
    });
  });

  // POST /api/stream/emit — emit an event { agentName, taskId, type, message, phase?, file? }
  app.post('/api/stream/emit', (req, res) => {
    const { agentName, taskId, type, message, phase, file } = req.body;
    if (!agentName || !taskId) return res.status(400).json({ ok: false, error: 'agentName and taskId required' });

    const event = { type: type || 'info', message: message || '', phase, file };
    const entry = appendEvent(agentName, taskId, event);
    broadcastEvent(agentName, taskId, entry);
    res.json({ ok: true, ts: entry.ts });
  });

  // GET /api/stream/recent/:taskId — last N events across all agents
  app.get('/api/stream/recent/:taskId', (req, res) => {
    const limit = parseInt(req.query.limit || '50', 10);
    const events = getRecentEvents(req.params.taskId, limit);
    res.json({ ok: true, events });
  });

  // GET /api/stream/history/:agent/:taskId — full history for one agent
  app.get('/api/stream/history/:agent/:taskId', (req, res) => {
    const limit = parseInt(req.query.limit || '200', 10);
    const events = getAgentHistory(req.params.agent, req.params.taskId, limit);
    res.json({ ok: true, events });
  });
}

module.exports = { appendEvent, broadcastEvent, getRecentEvents, getAgentHistory, registerStreamRoutes };
