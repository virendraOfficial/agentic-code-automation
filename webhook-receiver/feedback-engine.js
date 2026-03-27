'use strict';
const fs = require('fs');
const path = require('path');

const TASK_QUEUE_DIR = process.env.TASK_QUEUE_DIR ||
  path.join(process.env.HOME, '.claude/task-queue');
const FEEDBACK_DIR = path.join(TASK_QUEUE_DIR, 'feedback');

/**
 * Feedback Engine — Inter-agent communication + developer-to-agent directed feedback
 *
 * Three channels:
 * 1. DISCOVERY — agent finds something other agents should know
 *    e.g., "FreightUnit uses optimistic locking — always retry on CME"
 *
 * 2. DIRECTIVE — developer (Virendra) sends targeted instruction to specific agent(s)
 *    e.g., "Apollo: don't touch NotificationService, Athena is handling that"
 *
 * 3. BROADCAST — team-lead or developer sends info to ALL active agents
 *    e.g., "Base branch changed to hotfix/xyz for all agents"
 *
 * Agents poll GET /api/feedback/<taskId>/<agentName> at every step transition.
 * Messages marked as read after retrieval.
 */

// --- Storage ---

function ensureDir(taskId) {
  const dir = path.join(FEEDBACK_DIR, taskId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getFeedbackFile(taskId) {
  return path.join(ensureDir(taskId), 'messages.json');
}

function readMessages(taskId) {
  const file = getFeedbackFile(taskId);
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeMessages(taskId, messages) {
  fs.writeFileSync(getFeedbackFile(taskId), JSON.stringify(messages, null, 2));
}

// --- Core Operations ---

/**
 * Post a feedback message
 * @param {string} taskId
 * @param {object} msg - { from, to, channel, content, context }
 *   from: "Apollo" | "Virendra" | "developer"
 *   to: "Apollo" | "Athena" | "all" | "team-lead"
 *   channel: "discovery" | "directive" | "broadcast"
 *   content: the message text
 *   context: { file, line, service, finding } — optional structured context
 */
function postFeedback(taskId, msg) {
  const messages = readMessages(taskId);
  const entry = {
    id: `fb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    from: msg.from,
    to: msg.to || 'all',
    channel: msg.channel || 'broadcast',
    content: msg.content,
    context: msg.context || null,
    priority: msg.priority || 'normal', // normal | high | critical
    timestamp: Date.now(),
    readBy: [],
  };
  messages.push(entry);
  writeMessages(taskId, messages);
  return entry;
}

/**
 * Get unread feedback for a specific agent
 * Returns messages where: to === agentName OR to === "all"
 * Marks them as read by this agent
 */
function getFeedbackForAgent(taskId, agentName) {
  const messages = readMessages(taskId);
  const unread = messages.filter(m =>
    (m.to === agentName || m.to === 'all' || m.to === 'team-lead') &&
    !m.readBy.includes(agentName)
  );

  // Mark as read
  if (unread.length > 0) {
    for (const m of messages) {
      if (unread.some(u => u.id === m.id)) {
        m.readBy.push(agentName);
      }
    }
    writeMessages(taskId, messages);
  }

  return unread;
}

/**
 * Get all feedback for a task (for /feedback Telegram command)
 */
function getAllFeedback(taskId) {
  return readMessages(taskId);
}

/**
 * Get discovery digest — all discovery-channel messages for a task
 * Used by team-lead to understand what agents have found
 */
function getDiscoveryDigest(taskId) {
  const messages = readMessages(taskId);
  return messages
    .filter(m => m.channel === 'discovery')
    .map(m => ({
      from: m.from,
      content: m.content,
      context: m.context,
      timestamp: m.timestamp,
    }));
}

// --- Express Routes ---

function registerFeedbackRoutes(app) {

  // Agent posts a discovery or message
  // POST /api/feedback
  // Body: { taskId, from, to, channel, content, context, priority }
  app.post('/api/feedback', (req, res) => {
    const { taskId, from, to, channel, content, context, priority } = req.body;
    if (!taskId || !from || !content) {
      return res.status(400).json({ error: 'taskId, from, and content are required' });
    }
    const entry = postFeedback(taskId, { from, to, channel, content, context, priority });
    console.log(`[feedback] ${entry.channel}: ${entry.from} → ${entry.to}: ${entry.content.substring(0, 80)}`);
    res.json({ ok: true, id: entry.id });
  });

  // Agent polls for unread feedback
  // GET /api/feedback/:taskId/:agentName
  app.get('/api/feedback/:taskId/:agentName', (req, res) => {
    const { taskId, agentName } = req.params;
    const unread = getFeedbackForAgent(taskId, agentName);
    res.json({ ok: true, messages: unread, count: unread.length });
  });

  // Get all feedback for a task (for /feedback Telegram command)
  // GET /api/feedback/:taskId
  app.get('/api/feedback/:taskId', (req, res) => {
    const all = getAllFeedback(req.params.taskId);
    res.json({ ok: true, messages: all, count: all.length });
  });

  // Get discovery digest (what agents found)
  // GET /api/feedback/:taskId/discoveries
  app.get('/api/feedback/:taskId/discoveries', (req, res) => {
    const discoveries = getDiscoveryDigest(req.params.taskId);
    res.json({ ok: true, discoveries, count: discoveries.length });
  });

  // Developer sends directive to specific agent via Telegram proxy
  // POST /api/feedback/directive
  // Body: { taskId, to, content, priority }
  app.post('/api/feedback/directive', (req, res) => {
    const { taskId, to, content, priority } = req.body;
    if (!taskId || !to || !content) {
      return res.status(400).json({ error: 'taskId, to, and content required' });
    }
    const entry = postFeedback(taskId, {
      from: 'developer',
      to,
      channel: 'directive',
      content,
      priority: priority || 'high',
    });
    console.log(`[feedback] DIRECTIVE to ${to}: ${content.substring(0, 80)}`);
    res.json({ ok: true, id: entry.id });
  });

  // Broadcast to all agents
  // POST /api/feedback/broadcast
  // Body: { taskId, content, priority }
  app.post('/api/feedback/broadcast', (req, res) => {
    const { taskId, content, from, priority } = req.body;
    if (!taskId || !content) {
      return res.status(400).json({ error: 'taskId and content required' });
    }
    const entry = postFeedback(taskId, {
      from: from || 'developer',
      to: 'all',
      channel: 'broadcast',
      content,
      priority: priority || 'high',
    });
    console.log(`[feedback] BROADCAST: ${content.substring(0, 80)}`);
    res.json({ ok: true, id: entry.id });
  });
}

module.exports = { postFeedback, getFeedbackForAgent, getAllFeedback, getDiscoveryDigest, registerFeedbackRoutes };
