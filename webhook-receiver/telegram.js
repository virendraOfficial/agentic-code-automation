const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const convLog = require('./conversation-log');

let bot = null;
let chatId = config.telegram.chatId;

// Track when the bot started — ignore stale Telegram callbacks from before this time
const botStartEpoch = Math.floor(Date.now() / 1000);

function init() {
  bot = new TelegramBot(config.telegram.botToken, { polling: true });

  // Auto-detect chat ID from first message if not set
  if (!chatId || chatId === '<will-be-auto-detected>') {
    console.log('[telegram] Chat ID not set — send any message to the bot to auto-detect');
    bot.on('message', (msg) => {
      if (!chatId || chatId === '<will-be-auto-detected>') {
        chatId = msg.chat.id.toString();
        console.log(`[telegram] Chat ID detected: ${chatId}`);

        // Save to .env file
        const envPath = path.join(__dirname, '.env');
        let envContent = fs.readFileSync(envPath, 'utf8');
        envContent = envContent.replace(
          /TELEGRAM_CHAT_ID=.*/,
          `TELEGRAM_CHAT_ID=${chatId}`
        );
        fs.writeFileSync(envPath, envContent);

        // Also update ~/.claude/.env.telegram
        const telegramEnvContent = `BOT_TOKEN=${config.telegram.botToken}\nCHAT_ID=${chatId}\n`;
        fs.writeFileSync(config.paths.telegramEnv, telegramEnvContent);

        bot.sendMessage(chatId, 'Chat ID saved. Virendra Agent Bot is ready.');
      }
    });
  }

  // Handle callback queries (button presses)
  bot.on('callback_query', handleCallback);

  // Handle commands
  bot.onText(/^\/status/, handleStatusCommand);
  bot.onText(/^\/stop(.*)/, handleStopCommand);
  bot.onText(/^\/pause(.*)/, handlePauseCommand);
  bot.onText(/^\/resume(.*)/, handleResumeCommand);
  bot.onText(/^\/skip[_-]?review(.*)/, handleSkipReviewCommand);
  bot.onText(/^\/override(.*)/, handleOverrideCommand);
  bot.onText(/^\/logs(.*)/, handleLogsCommand);
  bot.onText(/^\/queue/, handleQueueCommand);
  bot.onText(/^\/interrupt(.+)/, handleInterruptCommand);
  bot.onText(/^\/dashboard/, handleDashboardCommand);
  bot.onText(/^\/retry (.+)/, handleRetryAgentCommand);
  bot.onText(/^\/explain/, handleExplainCommand);
  bot.onText(/^\/plan(.*)/, handlePlanCommand);
  bot.onText(/^\/live(.*)/, handleLiveCommand);
  bot.onText(/^\/agents(.*)/, handleAgentsCommand);
  bot.onText(/^\/feedback(.*)/, handleFeedbackCommand);
  bot.onText(/^\/tell (.+?) (.+)/, handleTellCommand);
  bot.onText(/^\/broadcast (.+)/, handleBroadcastCommand);
  bot.onText(/^\/discoveries/, handleDiscoveriesCommand);
  bot.onText(/^\/help/, handleHelpCommand);

  // Handle text replies (for branch names, plan edits)
  bot.on('message', handleTextReply);

  console.log('[telegram] Bot initialized');
  return bot;
}

async function handleCallback(query) {
  // Ignore stale callbacks from before this bot session (prevents ghost approvals on restart)
  const callbackTime = query.message?.date || 0;
  if (callbackTime < botStartEpoch) {
    console.log(`[telegram] Ignoring stale callback (msg date ${callbackTime} < bot start ${botStartEpoch})`);
    await bot.answerCallbackQuery(query.id, { text: 'Expired — bot restarted. Re-assign the task.' });
    return;
  }

  const data = query.data;
  const messageId = query.message.message_id;

  // Write callback response to file for team-lead skill to read
  const responsePath = path.join(config.paths.taskQueue, 'telegram-responses', `${messageId}.json`);

  if (data.startsWith('approve_task_')) {
    const taskId = data.replace('approve_task_', '');
    convLog.append(taskId, 'BUTTON', 'Approve Task');
    fs.writeFileSync(responsePath, JSON.stringify({ action: 'approve', taskId }));
    await bot.answerCallbackQuery(query.id, { text: 'Approved!' });
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId,
      message_id: messageId,
    });
    // Trigger the approval flow
    const { onTaskApproved } = require('./clickup');
    await onTaskApproved(taskId);
    await bot.sendMessage(chatId, `Team lead spawned for task ${taskId}.`);

  } else if (data.startsWith('reject_task_')) {
    const taskId = data.replace('reject_task_', '');
    convLog.append(taskId, 'BUTTON', 'Reject Task');
    fs.writeFileSync(responsePath, JSON.stringify({ action: 'reject', taskId }));
    await bot.answerCallbackQuery(query.id, { text: 'Rejected' });
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId,
      message_id: messageId,
    });
    const { rejectTask } = require('./clickup');
    await rejectTask(taskId);
    await bot.sendMessage(chatId, `Task ${taskId} moved back to 'to do'.`);

  } else if (data.startsWith('approve_plan_')) {
    const taskId = data.replace('approve_plan_', '');
    convLog.append(taskId, 'BUTTON', 'Approve Plan');
    fs.writeFileSync(responsePath, JSON.stringify({ action: 'approve_plan', taskId }));
    await bot.answerCallbackQuery(query.id, { text: 'Plan approved!' });
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId,
      message_id: messageId,
    });

  } else if (data.startsWith('reject_plan_')) {
    const taskId = data.replace('reject_plan_', '');
    convLog.append(taskId, 'BUTTON', 'Reject Plan');
    fs.writeFileSync(responsePath, JSON.stringify({ action: 'reject_plan', taskId }));
    await bot.answerCallbackQuery(query.id, { text: 'Plan rejected' });
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId,
      message_id: messageId,
    });

  } else if (data.startsWith('edit_plan_')) {
    const taskId = data.replace('edit_plan_', '');
    convLog.append(taskId, 'BUTTON', 'Edit Plan');
    fs.writeFileSync(responsePath, JSON.stringify({ action: 'edit_plan', taskId }));
    await bot.answerCallbackQuery(query.id, { text: 'Send your changes as a reply' });

  } else if (data.startsWith('branch_main_')) {
    const service = data.replace('branch_main_', '');
    fs.writeFileSync(responsePath, JSON.stringify({ action: 'branch', service, value: 'main' }));
    await bot.answerCallbackQuery(query.id, { text: `Using main for ${service}` });
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
      chat_id: chatId,
      message_id: messageId,
    });

  } else if (data.startsWith('retry_agent_')) {
    const agentInfo = data.replace('retry_agent_', '');
    fs.writeFileSync(responsePath, JSON.stringify({ action: 'retry', agent: agentInfo }));
    await bot.answerCallbackQuery(query.id, { text: 'Retrying...' });

  } else if (data.startsWith('skip_agent_')) {
    const agentInfo = data.replace('skip_agent_', '');
    fs.writeFileSync(responsePath, JSON.stringify({ action: 'skip', agent: agentInfo }));
    await bot.answerCallbackQuery(query.id, { text: 'Skipped' });

  } else if (data.startsWith('cmd_')) {
    await handleCommandCallback(query);
  }
}

// --- Telegram Commands ---

async function handleQueueCommand(msg) {
  const { getActiveTaskId, getWaitingQueue } = require('./clickup');
  const activeId = getActiveTaskId();
  const queue = getWaitingQueue();

  let text = '*Task Queue*\n\n';
  if (activeId) {
    const state = require('./state-manager');
    const active = state.getActiveTask();
    text += `▶️ Active: ${active?.name || activeId}\n`;
  } else {
    text += 'No active task\n';
  }

  if (queue.length > 0) {
    text += `\n⏳ Waiting (${queue.length}):\n`;
    queue.forEach((taskId, i) => {
      text += `  ${i + 1}. ${taskId}\n`;
    });
  } else {
    text += '\nQueue empty';
  }

  bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
}

async function handleDashboardCommand(msg) {
  const state = require('./state-manager');
  const active = state.getActiveTask();

  let text = '*System Dashboard*\n\n';

  // Server status — check health endpoint
  try {
    const port = config.server?.port || 3050;
    await axios.get(`http://localhost:${port}/health`, { timeout: 2000 });
    text += 'Server: online\n';
  } catch (e) {
    text += 'Server: offline/unreachable\n';
  }

  // Queue status — scan task-queue dirs
  const pendingDir = path.join(config.paths.taskQueue, 'pending');
  const inProgressDir = path.join(config.paths.taskQueue, 'in-progress');
  let pendingCount = 0, inProgressCount = 0;
  try { pendingCount = fs.readdirSync(pendingDir).length; } catch (e) {}
  try { inProgressCount = fs.readdirSync(inProgressDir).length; } catch (e) {}
  text += `Queue: ${pendingCount} pending, ${inProgressCount} in-progress\n\n`;

  // Active task + agent statuses
  if (active) {
    text += `*Active:* ${active.name || active.taskId}\n`;
    text += `Status: ${active.status || '?'}\n`;
    text += `Step: ${active.teamLeadStep || '?'}\n`;

    const agents = Object.values(active.agents || {});
    if (agents.length > 0) {
      text += '\nAgents:\n';
      for (const agent of agents) {
        const pr = agent.pr ? ` -> ${agent.pr}` : '';
        const review = agent.reviewRound ? ` (review ${agent.reviewRound}/3)` : '';
        text += `  ${agent.name}: ${agent.status || '?'}${review}${pr}\n`;
      }
    }
  } else {
    text += 'No active task\n';
  }

  // Metrics if available
  const metricsDir = path.join(config.paths.taskQueue, 'metrics');
  try {
    const files = fs.readdirSync(metricsDir).filter(f => f.endsWith('.json')).sort().reverse();
    if (files.length > 0) {
      const latest = JSON.parse(fs.readFileSync(path.join(metricsDir, files[0]), 'utf8'));
      text += '\n*Metrics (latest):*\n';
      if (latest.tasksCompleted != null) text += `  Tasks completed: ${latest.tasksCompleted}\n`;
      if (latest.avgDuration != null) text += `  Avg duration: ${latest.avgDuration}\n`;
      if (latest.successRate != null) text += `  Success rate: ${latest.successRate}\n`;
    }
  } catch (e) {}

  bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
}

async function handleRetryAgentCommand(msg, match) {
  const agentName = (match[1] || '').trim();
  if (!agentName) {
    bot.sendMessage(msg.chat.id, 'Usage: /retry <agent_name>');
    return;
  }

  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active task.');
    return;
  }

  const agentState = active.agents?.[agentName];
  if (!agentState) {
    bot.sendMessage(msg.chat.id, `No agent "${agentName}" found.\nActive agents: ${Object.keys(active.agents || {}).join(', ') || 'none'}`);
    return;
  }

  // Send retry instruction to existing team-lead session (non-destructive)
  const { hasActiveSession, sendToTeamLead } = require('./clickup');
  if (!hasActiveSession(active.taskId)) {
    bot.sendMessage(msg.chat.id, 'No active team-lead session. Use /interrupt to start one.');
    return;
  }

  sendToTeamLead(active.taskId, `Retry agent ${agentName}. Respawn this agent in its worktree with the same scope.`);
  bot.sendMessage(msg.chat.id, `Retry signal sent for ${agentName}. Team-lead will respawn it.`);
}

async function handleExplainCommand(msg) {
  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active task.');
    return;
  }

  let text = `*Explain: ${active.name || active.taskId}*\n\n`;

  // Read context file
  const contextPath = path.join(config.paths.taskQueue, 'context', `${active.taskId}.json`);
  let context = null;
  try {
    context = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
  } catch (e) {}

  // Current phase/step
  text += `*Phase:* ${active.teamLeadStep || active.status || 'unknown'}\n`;
  if (active.teamLeadDetail) text += `*Doing:* ${active.teamLeadDetail}\n`;

  // Affected services
  if (context?.services?.length) {
    text += `*Services:* ${context.services.join(', ')}\n`;
  } else if (active.services?.length) {
    text += `*Services:* ${active.services.join(', ')}\n`;
  }

  // Plan summary
  if (context?.plan) {
    const planSnippet = typeof context.plan === 'string'
      ? context.plan.split('\n').slice(0, 10).join('\n')
      : JSON.stringify(context.plan).substring(0, 500);
    text += `\n*Plan:*\n${planSnippet}\n`;
  }

  // Agent statuses
  const agents = Object.values(active.agents || {});
  if (agents.length > 0) {
    text += '\n*Agents:*\n';
    for (const agent of agents) {
      const pr = agent.pr ? ` -> ${agent.pr}` : '';
      text += `  ${agent.name}: ${agent.status || '?'}${pr}\n`;
    }
  }

  // Last action from activity log
  const activityPath = path.join(config.paths.taskQueue, 'activity', `virendra-${active.taskId}.md`);
  try {
    const content = fs.readFileSync(activityPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim() && !l.startsWith('#') && !l.startsWith('<!--'));
    if (lines.length > 0) {
      text += `\n*Last action:* ${lines[lines.length - 1].trim()}`;
    }
  } catch (e) {}

  bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown' });
}

async function handlePlanCommand(msg, match) {
  const arg = (match[1] || '').trim();
  const { getLatestPlan, getPlans } = require('./plan-store');
  const state = require('./state-manager');
  const active = state.getActiveTask();

  // Determine taskId: from arg, or active task
  const taskId = arg || active?.taskId;
  if (!taskId) {
    bot.sendMessage(msg.chat.id, 'No active task. Usage: /plan [taskId]');
    return;
  }

  const latest = getLatestPlan(taskId);
  if (!latest) {
    bot.sendMessage(msg.chat.id, `No plan saved for task ${taskId}.`);
    return;
  }

  const allPlans = getPlans(taskId);
  const header = `*Plan v${latest.version}* (${allPlans.length} version${allPlans.length > 1 ? 's' : ''}) — ${taskId}\n\n`;

  // Strip HTML comment header from content for display
  let content = latest.content.replace(/^<!--.*?-->\n*/s, '');

  // Truncate to Telegram's 4096 char limit
  const maxLen = 4096 - header.length - 20;
  if (content.length > maxLen) {
    content = content.substring(0, maxLen) + '\n\n... (truncated)';
  }

  bot.sendMessage(msg.chat.id, header + content, { parse_mode: 'Markdown' }).catch(() => {
    // Markdown failed — retry plain
    bot.sendMessage(msg.chat.id, header.replace(/\*/g, '') + content);
  });
}

async function handleLiveCommand(msg, match) {
  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active task.');
    return;
  }

  const taskId = active.taskId;
  const typeIcons = { info: 'i', grep: 'S', read: 'R', write: 'W', conclusion: 'C', error: 'E', phase: 'P' };

  try {
    const port = config.server?.port || 3050;
    const { data } = await axios.get(`http://localhost:${port}/api/stream/recent/${taskId}?limit=30`, { timeout: 3000 });
    const events = data.events || [];

    if (events.length === 0) {
      bot.sendMessage(msg.chat.id, `No stream events for ${taskId} yet.`);
      return;
    }

    // Group latest event per agent
    const latestByAgent = {};
    for (const ev of events) {
      const agent = ev.agent || 'unknown';
      if (!latestByAgent[agent]) latestByAgent[agent] = ev;
    }

    let text = `Live — ${active.name || taskId}\n\n`;
    for (const [agent, ev] of Object.entries(latestByAgent)) {
      const icon = typeIcons[ev.type] || '?';
      const age = Math.round((Date.now() - ev.ts) / 1000);
      const ageStr = age < 60 ? `${age}s` : `${Math.round(age / 60)}m`;
      const file = ev.file ? ` [${ev.file}]` : '';
      text += `[${icon}] ${agent} (${ageStr} ago)${file}\n  ${ev.message || ''}\n\n`;
    }

    // Show last 5 events chronologically
    text += 'Recent:\n';
    events.slice(0, 5).forEach(ev => {
      const icon = typeIcons[ev.type] || '?';
      text += `  [${icon}] ${ev.agent}: ${(ev.message || '').substring(0, 60)}\n`;
    });

    const keyboard = {
      inline_keyboard: [[
        { text: 'Refresh', callback_data: 'cmd_live' },
        { text: 'Pause', callback_data: 'cmd_pause_all' },
        { text: 'Stop', callback_data: 'cmd_stop_all' },
      ]],
    };

    bot.sendMessage(msg.chat.id, text, { reply_markup: keyboard });
  } catch (e) {
    bot.sendMessage(msg.chat.id, `Stream unavailable: ${e.message}`);
  }
}

async function handleAgentsCommand(msg, match) {
  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active task.');
    return;
  }

  const agents = Object.values(active.agents || {});
  if (agents.length === 0) {
    bot.sendMessage(msg.chat.id, `No agents spawned for ${active.name || active.taskId}.`);
    return;
  }

  let text = `Agents — ${active.name || active.taskId}\n\n`;
  const buttons = [];

  for (const agent of agents) {
    const statusIcon = agent.status === 'done' ? 'D'
      : agent.status === 'error' ? 'E'
      : agent.status === 'reviewing' ? 'R'
      : 'W';
    const pr = agent.pr ? `\n  PR: ${agent.pr}` : '';
    const review = agent.reviewRound ? `\n  Review: round ${agent.reviewRound}/3 — ${agent.reviewVerdict || 'pending'}` : '';
    const error = agent.error ? `\n  Error: ${agent.error}` : '';

    text += `[${statusIcon}] ${agent.name}\n`;
    text += `  Service: ${agent.service || '?'}\n`;
    text += `  Scope: ${agent.scope || '?'}\n`;
    text += `  Status: ${agent.status || '?'}${review}${pr}${error}\n\n`;

    // Add retry button for failed/stuck agents
    if (agent.status === 'error' || agent.status === 'stuck') {
      buttons.push([
        { text: `Retry ${agent.name}`, callback_data: `cmd_retry_agent_${agent.name}` },
        { text: `Logs ${agent.name}`, callback_data: `cmd_logs_${agent.name}` },
      ]);
    }
  }

  const opts = buttons.length > 0 ? { reply_markup: { inline_keyboard: buttons } } : {};
  bot.sendMessage(msg.chat.id, text, opts);
}

async function handleHelpCommand(msg) {
  const text = `Agni Code Bot — Commands

CONTROL:
/status — agent status + Stop/Pause/Refresh buttons
/stop — kill all agents, start next queued task
/pause — pause after current step completes
/resume — resume paused task
/queue — view active + waiting tasks
/retry <agent> — retry single agent without killing team-lead

REVIEW:
/skip_review <agent> — skip Prometheus, create PR directly
/skip_review — skip review for ALL agents
/override <agent> — approve agent's code as-is, ship it

MONITORING:
/dashboard — system health, queue status, metrics
/explain — current thinking, plan, agent statuses
/logs — last 20 lines of activity log
/plan — show current plan version + content
/live — real-time agent activity stream with type icons
/agents — full agent status board with retry buttons

DEBUG:
/interrupt <message> — KILL team-lead and restart with your instruction (urgent)

FEEDBACK:
/tell <agent> <msg> — send directive to specific agent
/broadcast <msg> — send to ALL active agents
/feedback — view recent feedback messages
/discoveries — what agents have found so far

MESSAGING:
Just type any message — it gets queued for Virendra. Non-destructive.
Use /interrupt for urgent kill+restart.

/help — this message`;
  bot.sendMessage(msg.chat.id, text);
}

async function handleStatusCommand(msg) {
  const state = require('./state-manager');
  const status = state.formatStatus();
  const keyboard = {
    inline_keyboard: [[
      { text: 'Stop All', callback_data: 'cmd_stop_all' },
      { text: 'Pause', callback_data: 'cmd_pause_all' },
      { text: 'Refresh', callback_data: 'cmd_status' },
    ]],
  };
  try {
    await bot.sendMessage(msg.chat.id, `Agent Status\n\n${status}`, {
      reply_markup: keyboard,
    });
  } catch (err) {
    console.error(`[telegram] Status send failed: ${err.message}`);
    bot.sendMessage(msg.chat.id, `Status:\n${status}`);
  }
}

async function handleStopCommand(msg, match) {
  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active tasks to stop.');
    return;
  }
  state.setSignal(active.taskId, 'stop');
  state.updateTaskState(active.taskId, { status: 'stopped', completedAt: new Date().toISOString() });

  // Kill team-lead process and clear session
  try {
    require('child_process').execSync(`pkill -f "claude.*Virendra" 2>/dev/null`);
  } catch (e) {}

  const { getWaitingQueue, processNextInQueue, clearSession } = require('./clickup');
  clearSession(active.taskId);
  const queueLen = getWaitingQueue().length;

  bot.sendMessage(msg.chat.id, `🛑 Stopped: ${active.name || active.taskId}\n${queueLen > 0 ? `Processing next in queue (${queueLen} waiting)...` : 'No more tasks.'}`);

  // Process next queued task after a delay
  if (queueLen > 0) {
    setTimeout(() => processNextInQueue(), 3000);
  }
}

async function handlePauseCommand(msg, match) {
  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active tasks to pause.');
    return;
  }
  state.setSignal(active.taskId, 'pause');
  bot.sendMessage(msg.chat.id, `⏸ Pause signal sent for: ${active.name || active.taskId}\nAgents will pause after current step.`);
}

async function handleResumeCommand(msg, match) {
  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No paused tasks to resume.');
    return;
  }
  state.clearSignal(active.taskId, 'pause');
  bot.sendMessage(msg.chat.id, `▶️ Resumed: ${active.name || active.taskId}`);
}

async function handleSkipReviewCommand(msg, match) {
  const state = require('./state-manager');
  const agentName = (match[1] || '').trim();
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active tasks.');
    return;
  }
  if (agentName) {
    state.setSignal(active.taskId, `skip_review_${agentName}`);
    bot.sendMessage(msg.chat.id, `⏭ Skip review for ${agentName}. PR will be created directly.`);
  } else {
    state.setSignal(active.taskId, 'skip_review_all');
    bot.sendMessage(msg.chat.id, `⏭ Skip review for ALL agents. PRs will be created directly.`);
  }
}

async function handleOverrideCommand(msg, match) {
  const state = require('./state-manager');
  const agentName = (match[1] || '').trim();
  const active = state.getActiveTask();
  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active tasks.');
    return;
  }
  if (agentName) {
    state.setSignal(active.taskId, `override_${agentName}`);
    bot.sendMessage(msg.chat.id, `✅ Override: ${agentName}'s code approved as-is. PR will be created with current state.`);
  } else {
    bot.sendMessage(msg.chat.id, 'Usage: /override <agent_name> (e.g., /override Apollo)');
  }
}

async function handleLogsCommand(msg, match) {
  const agentName = (match[1] || '').trim();
  const state = require('./state-manager');
  const active = state.getActiveTask();

  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active tasks.');
    return;
  }

  // If agent name specified, show agent-specific info
  if (agentName) {
    const agentState = active.agents?.[agentName];
    if (!agentState) {
      bot.sendMessage(msg.chat.id, `No agent named "${agentName}" found.\nActive agents: ${Object.keys(active.agents || {}).join(', ') || 'none'}`);
      return;
    }

    // Build structured agent log
    let text = `--- ${agentName} ---\n\n`;
    text += `Status: ${agentState.status || 'unknown'}\n`;
    if (agentState.service) text += `Service: ${agentState.service}\n`;
    if (agentState.scope) text += `Scope: ${agentState.scope}\n`;
    if (agentState.branch) text += `Branch: ${agentState.branch}\n`;
    if (agentState.reviewRound) text += `Review round: ${agentState.reviewRound}/3\n`;
    if (agentState.reviewVerdict) text += `Last verdict: ${agentState.reviewVerdict}\n`;
    if (agentState.pr) text += `PR: ${agentState.pr}\n`;
    if (agentState.error) text += `Error: ${agentState.error}\n`;

    // Check for review file
    const reviewPath = `/tmp/review-${active.taskId}-${agentName}.md`;
    if (fs.existsSync(reviewPath)) {
      const review = fs.readFileSync(reviewPath, 'utf8');
      const summary = review.split('\n').filter(l => l.trim()).slice(0, 15).join('\n');
      text += `\n--- Last Review ---\n${summary}`;
    }

    bot.sendMessage(msg.chat.id, text);
    return;
  }

  // No agent specified — show structured task log
  const activityPath = path.join(config.paths.taskQueue, 'activity', `virendra-${active.taskId}.md`);

  if (fs.existsSync(activityPath)) {
    const content = fs.readFileSync(activityPath, 'utf8');

    // Parse the activity log into Done and In Progress sections
    const doneLines = [];
    const progressLines = [];
    let currentSection = null;

    for (const line of content.split('\n')) {
      if (line.includes('## Done')) { currentSection = 'done'; continue; }
      if (line.includes('## In Progress')) { currentSection = 'progress'; continue; }
      if (line.startsWith('#')) continue; // skip headers

      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('<!--')) continue;

      if (currentSection === 'done') doneLines.push(trimmed);
      if (currentSection === 'progress') progressLines.push(trimmed);
    }

    // Build structured output
    let text = `--- ${active.name || active.taskId} ---\n\n`;

    // Team-lead status
    text += `Team Lead: Virendra\n`;
    text += `Step: ${active.teamLeadStep || active.status || '?'}\n`;
    if (active.teamLeadDetail) text += `Doing: ${active.teamLeadDetail}\n`;
    text += '\n';

    // Completed items (last 5)
    if (doneLines.length > 0) {
      text += `Completed (${doneLines.length} total, last 5):\n`;
      doneLines.slice(-5).forEach(l => { text += `  ${l}\n`; });
      text += '\n';
    }

    // In progress
    if (progressLines.length > 0) {
      text += `In Progress:\n`;
      progressLines.forEach(l => { text += `  ${l}\n`; });
      text += '\n';
    }

    // Agents summary
    const agents = Object.values(active.agents || {});
    if (agents.length > 0) {
      text += `Agents:\n`;
      for (const agent of agents) {
        const pr = agent.pr ? ` -> ${agent.pr}` : '';
        const review = agent.reviewRound ? ` (review ${agent.reviewRound}/3)` : '';
        text += `  ${agent.name}: ${agent.status || '?'}${review}${pr}\n`;
      }
      text += '\n';
    }

    // Pending instructions
    const instrDir = require('path').join(config.paths.taskQueue, 'instructions', active.taskId);
    try {
      const instrCount = fs.readdirSync(instrDir).length;
      if (instrCount > 0) text += `${instrCount} queued instruction(s) pending\n`;
    } catch (e) {}

    bot.sendMessage(msg.chat.id, text);
  } else {
    // No activity log — show state summary
    let text = `--- ${active.name || active.taskId} ---\n\n`;
    text += `Status: ${active.status || '?'}\n`;
    text += `Team Lead: ${active.teamLeadStep || 'unknown'}\n`;
    if (active.teamLeadDetail) text += `Doing: ${active.teamLeadDetail}\n`;
    text += `Started: ${active.startedAt || '?'}\n`;

    const agents = Object.values(active.agents || {});
    if (agents.length > 0) {
      text += `\nAgents:\n`;
      for (const agent of agents) {
        text += `  ${agent.name}: ${agent.status || '?'}\n`;
      }
    }

    bot.sendMessage(msg.chat.id, text);
  }
}

// Handle command callbacks from inline buttons
async function handleCommandCallback(query) {
  const data = query.data;

  if (data === 'cmd_stop_all') {
    await handleStopCommand({ chat: { id: chatId } }, []);
    await bot.answerCallbackQuery(query.id, { text: 'Stopped' });
  } else if (data === 'cmd_pause_all') {
    await handlePauseCommand({ chat: { id: chatId } }, []);
    await bot.answerCallbackQuery(query.id, { text: 'Paused' });
  } else if (data === 'cmd_status') {
    await handleStatusCommand({ chat: { id: chatId } });
    await bot.answerCallbackQuery(query.id, { text: 'Refreshed' });
  } else if (data.startsWith('cmd_live')) {
    await handleLiveCommand({ chat: { id: chatId } }, [data, '']);
    await bot.answerCallbackQuery(query.id, { text: 'Refreshed' });
  } else if (data.startsWith('cmd_retry_agent_')) {
    const agentName = data.replace('cmd_retry_agent_', '');
    await handleRetryAgentCommand({ chat: { id: chatId } }, [null, agentName]);
    await bot.answerCallbackQuery(query.id, { text: `Retrying ${agentName}` });
  }
}

// --- Free-form message handler (non-destructive — queues instruction) ---

async function handleFreeformMessage(msg) {
  const state = require('./state-manager');
  const active = state.getActiveTask();

  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active task. Assign a task on ClickUp first.');
    return;
  }

  const instruction = msg.text;
  const { hasActiveSession, sendToTeamLead } = require('./clickup');

  if (hasActiveSession(active.taskId)) {
    // Resume existing session with this message — non-destructive
    console.log(`[telegram] Sending to existing session: ${instruction.substring(0, 80)}...`);
    bot.sendMessage(msg.chat.id, `Sent to Virendra (same session). Processing...`);
    sendToTeamLead(active.taskId, instruction);
  } else {
    // No session — queue instruction and start new session
    console.log(`[telegram] No session, starting new + sending: ${instruction.substring(0, 80)}...`);
    bot.sendMessage(msg.chat.id, `Starting Virendra with your instruction...`);
    sendToTeamLead(active.taskId, instruction);
  }
}

// --- /interrupt command — kills team-lead and respawns with message ---

async function handleInterruptCommand(msg, match) {
  const state = require('./state-manager');
  const active = state.getActiveTask();

  if (!active) {
    bot.sendMessage(msg.chat.id, 'No active task to interrupt.');
    return;
  }

  const instruction = (match[1] || '').trim();
  if (!instruction) {
    bot.sendMessage(msg.chat.id, 'Usage: /interrupt <your instruction>');
    return;
  }

  console.log(`[telegram] INTERRUPT: ${instruction.substring(0, 80)}...`);

  // Kill running team-lead and clear session — forces fresh start
  try {
    require('child_process').execSync(`pkill -f "claude.*Virendra" 2>/dev/null`);
  } catch (e) {}

  const { clearSession, spawnTeamLead } = require('./clickup');
  clearSession(active.taskId);

  bot.sendMessage(msg.chat.id, `Interrupted + session cleared. Fresh restart with your instruction...`);

  setTimeout(() => {
    spawnTeamLead(active.taskId, `\n\nURGENT INSTRUCTION FROM USER (via /interrupt, highest priority):\n---\n${instruction}\n---\nDrop current work, read your saved context, then apply this instruction immediately.`);
  }, 2000);
}

// Pending reply context for text-based responses (branch names, plan edits)
let pendingReplyContext = null;

function setPendingReply(context) {
  pendingReplyContext = context;
}

function handleTextReply(msg) {
  if (!msg.text) return;
  if (msg.text.startsWith('/')) return; // ignore commands

  // Log incoming user message to conversation log
  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (active?.taskId) {
    convLog.append(active.taskId, 'USER', msg.text);
  }

  // If no pending reply context, treat as free-form instruction to team-lead
  if (!pendingReplyContext) {
    handleFreeformMessage(msg);
    return;
  }

  const responsePath = path.join(
    config.paths.taskQueue, 'telegram-responses',
    `${pendingReplyContext.messageId}.json`
  );
  fs.writeFileSync(responsePath, JSON.stringify({
    action: pendingReplyContext.action,
    value: msg.text,
    taskId: pendingReplyContext.taskId,
  }));

  // If this is a branch reply, send to existing session
  if (pendingReplyContext.action === 'branch_custom' && pendingReplyContext.taskId) {
    const state = require('./state-manager');
    const active = state.getActiveTask();
    if (active) {
      bot.sendMessage(chatId, `Branch info received. Sending to Virendra...`);
      const { sendToTeamLead } = require('./clickup');
      sendToTeamLead(active.taskId, `User provided branch info: "${msg.text}". Continue from where you left off.`);
    }
  }

  // If this is a plan edit response, send to existing session
  if (pendingReplyContext.action === 'edit_plan_text' && pendingReplyContext.taskId) {
    const taskId = pendingReplyContext.taskId;
    bot.sendMessage(chatId, `Edit feedback received. Sending to Virendra...`);
    const { sendToTeamLead } = require('./clickup');
    sendToTeamLead(taskId, `USER EDIT FEEDBACK on the plan:\n---\n${msg.text}\n---\nRevise your plan based on this feedback, then send updated plan to Telegram for approval.`);
  }

  pendingReplyContext = null;
}

// --- Send helpers ---

async function notifyTaskAssigned(task) {
  if (!chatId) {
    console.log('[telegram] No chat ID yet — cannot send notification');
    return;
  }

  const description = (task.description || '').substring(0, 200);
  const servicesLine = task.detectedServices?.length
    ? `*Services detected (preliminary — may narrow after exploration):* ${task.detectedServices.join(', ')}\nTeam-lead will confirm actual scope.\n`
    : '';
  const typeLine = task.detectedType ? `*Detected type:* ${task.detectedType}\n` : '';
  const text = `*New task assigned:* ${task.name}\n` +
    `*List:* ${task.list || 'N/A'}\n` +
    `*Assigned by:* ${task.creator || 'Unknown'}\n` +
    typeLine + servicesLine + `\n` +
    `${description}${description.length >= 200 ? '...' : ''}\n\n` +
    `Add remarks on ClickUp (services, branches), then approve here.`;

  const keyboard = {
    inline_keyboard: [[
      { text: 'Approve', callback_data: `approve_task_${task.id}` },
      { text: 'Reject', callback_data: `reject_task_${task.id}` },
      { text: 'View on ClickUp', url: task.url },
    ]],
  };

  return bot.sendMessage(chatId, text, {
    parse_mode: 'Markdown',
    reply_markup: keyboard,
  });
}

async function notifyTeamLeadStarted(taskName, agentCount) {
  return bot.sendMessage(chatId,
    `Virendra started on: *${taskName}*\nDeveloper agents: ${agentCount}`,
    { parse_mode: 'Markdown' }
  );
}

async function sendPlanForApproval(taskId, taskName, planSummary) {
  const keyboard = {
    inline_keyboard: [[
      { text: 'Approve Plan', callback_data: `approve_plan_${taskId}` },
      { text: 'Edit', callback_data: `edit_plan_${taskId}` },
      { text: 'Reject', callback_data: `reject_plan_${taskId}` },
    ]],
  };

  const msg = await bot.sendMessage(chatId,
    `*Plan for:* ${taskName}\n\n${planSummary}`,
    { parse_mode: 'Markdown', reply_markup: keyboard }
  );

  // Set pending reply context for edit responses
  setPendingReply({ messageId: msg.message_id, action: 'edit_plan_text', taskId });
  return msg;
}

async function notifyAgentStarted(agentName, scope) {
  return bot.sendMessage(chatId, `${agentName} started: ${scope}`);
}

async function notifyAgentDone(agentName, prUrl) {
  const keyboard = prUrl ? {
    inline_keyboard: [[{ text: 'View PR', url: prUrl }]],
  } : undefined;

  return bot.sendMessage(chatId, `${agentName} done: ${prUrl || 'no PR'}`, {
    reply_markup: keyboard,
  });
}

async function notifyAgentFailed(agentName, error, taskId) {
  const keyboard = {
    inline_keyboard: [[
      { text: 'Retry', callback_data: `retry_agent_${taskId}_${agentName}` },
      { text: 'Skip', callback_data: `skip_agent_${taskId}_${agentName}` },
    ]],
  };

  return bot.sendMessage(chatId,
    `${agentName} failed: ${error}`,
    { reply_markup: keyboard }
  );
}

async function notifyAllDone(taskName, prs, clickupUrl) {
  const prList = prs.map(p => `  ${p.agent} — ${p.url}`).join('\n');
  const keyboard = clickupUrl ? {
    inline_keyboard: [[{ text: 'View on ClickUp', url: clickupUrl }]],
  } : undefined;

  return bot.sendMessage(chatId,
    `*All done:* ${taskName}\n\nPRs created:\n${prList}\n\nTask moved to 'in review'`,
    { parse_mode: 'Markdown', reply_markup: keyboard }
  );
}

async function askBranch(service, messageId) {
  const keyboard = {
    inline_keyboard: [[
      { text: 'Use main', callback_data: `branch_main_${service}` },
    ]],
  };

  const msg = await bot.sendMessage(chatId,
    `Base branch missing for: *${service}*\nReply with branch name or tap Use main`,
    { parse_mode: 'Markdown', reply_markup: keyboard }
  );

  setPendingReply({ messageId: msg.message_id, action: 'branch_custom', taskId: service });
  return msg;
}

async function sendMessage(text, options = {}) {
  // Log outgoing message to conversation log
  const state = require('./state-manager');
  const active = state.getActiveTask();
  if (active?.taskId) {
    convLog.append(active.taskId, 'SYSTEM', text);
  }

  try {
    return await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', ...options });
  } catch (err) {
    // Markdown parse failed — retry without parse_mode
    if (err.message && err.message.includes("can't parse entities")) {
      console.log('[telegram] Markdown failed, retrying as plain text');
      const { parse_mode, ...rest } = options;
      return bot.sendMessage(chatId, text, rest);
    }
    throw err;
  }
}

// --- Feedback Engine Commands ---

// /feedback — view recent feedback messages
async function handleFeedbackCommand(msg) {
  const stateManager = require('./state-manager');
  const active = stateManager.getActiveTask();
  if (!active) return bot.sendMessage(msg.chat.id, 'No active task.');
  try {
    const ax = require('axios');
    const res = await ax.get(`http://localhost:3050/api/feedback/${active.taskId}`);
    const messages = res.data.messages || [];
    if (messages.length === 0) return bot.sendMessage(msg.chat.id, 'No feedback messages yet.');
    const last10 = messages.slice(-10);
    let text = `Feedback (${last10.length} of ${messages.length})\n\n`;
    for (const m of last10) {
      const age = Math.round((Date.now() - m.timestamp) / 60000);
      const ch = m.channel === 'discovery' ? 'DISCOVERY' : m.channel === 'directive' ? 'DIRECTIVE' : 'BROADCAST';
      text += `[${ch}] ${m.from} -> ${m.to} (${age}m ago)\n${m.content.substring(0, 100)}\n\n`;
    }
    bot.sendMessage(msg.chat.id, text);
  } catch (e) {
    bot.sendMessage(msg.chat.id, `Error: ${e.message}`);
  }
}

// /tell <agent> <message> — send directive to specific agent
async function handleTellCommand(msg, match) {
  const stateManager = require('./state-manager');
  const active = stateManager.getActiveTask();
  if (!active) return bot.sendMessage(msg.chat.id, 'No active task.');
  const agentName = match[1];
  const content = match[2];
  try {
    const ax = require('axios');
    await ax.post('http://localhost:3050/api/feedback/directive', { taskId: active.taskId, to: agentName, content });
    bot.sendMessage(msg.chat.id, `Directive sent to ${agentName}: "${content.substring(0, 80)}"`);
  } catch (e) {
    bot.sendMessage(msg.chat.id, `Failed: ${e.message}`);
  }
}

// /broadcast <message> — send to all active agents
async function handleBroadcastCommand(msg, match) {
  const stateManager = require('./state-manager');
  const active = stateManager.getActiveTask();
  if (!active) return bot.sendMessage(msg.chat.id, 'No active task.');
  const content = match[1];
  try {
    const ax = require('axios');
    await ax.post('http://localhost:3050/api/feedback/broadcast', { taskId: active.taskId, content });
    bot.sendMessage(msg.chat.id, `Broadcast to all agents: "${content.substring(0, 80)}"`);
  } catch (e) {
    bot.sendMessage(msg.chat.id, `Failed: ${e.message}`);
  }
}

// /discoveries — what agents have found so far
async function handleDiscoveriesCommand(msg) {
  const stateManager = require('./state-manager');
  const active = stateManager.getActiveTask();
  if (!active) return bot.sendMessage(msg.chat.id, 'No active task.');
  try {
    const ax = require('axios');
    const res = await ax.get(`http://localhost:3050/api/feedback/${active.taskId}/discoveries`);
    const discoveries = res.data.discoveries || [];
    if (discoveries.length === 0) return bot.sendMessage(msg.chat.id, 'No discoveries yet.');
    let text = `Discoveries (${discoveries.length})\n\n`;
    for (const d of discoveries) {
      const age = Math.round((Date.now() - d.timestamp) / 60000);
      text += `${d.from} (${age}m ago):\n${d.content.substring(0, 120)}`;
      if (d.context?.file) text += `\n  File: ${d.context.file}`;
      text += '\n\n';
    }
    bot.sendMessage(msg.chat.id, text);
  } catch (e) {
    bot.sendMessage(msg.chat.id, `Error: ${e.message}`);
  }
}

module.exports = {
  init,
  notifyTaskAssigned,
  notifyTeamLeadStarted,
  sendPlanForApproval,
  notifyAgentStarted,
  notifyAgentDone,
  notifyAgentFailed,
  notifyAllDone,
  askBranch,
  sendMessage,
  setPendingReply,
};
