const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const telegram = require('./telegram');

const SKILL_DIR = path.join(process.env.HOME, '.claude/plugins/skills/team-lead');

/**
 * Build scoped allowedTools array based on service paths and task type.
 * Replaces --dangerously-skip-permissions with least-privilege tool scoping.
 */
function buildScopedTools(servicePaths, taskType) {
  const tools = [
    // Always allowed — read-only exploration
    'Read', 'Glob', 'Grep',
    'Bash(git *)',
    `Bash(cat ${SKILL_DIR}/**)`,
    'Bash(curl localhost:3050/*)',
  ];

  // Per-service: write + execute within service dirs
  for (const sp of servicePaths) {
    tools.push(`Write(${sp}/**)`);
    tools.push(`Bash(cd ${sp} && *)`);
  }

  // Task-type specific
  if (['feature', 'refactor', 'bug'].includes(taskType)) {
    tools.push('Bash(npm install *)');
    tools.push('Bash(./gradlew *)');
    tools.push('Bash(mvn *)');
  }

  if (taskType === 'debug') {
    tools.push('Bash(tail -n * /tmp/*)');
    // Broader read for debug — allow reading any file
    tools.push('Bash(cat /var/log/*)');
  }

  // code-review-graph MCP tools — available for all task types
  tools.push(
    'mcp__code-review-graph__semantic_search_nodes_tool',
    'mcp__code-review-graph__query_graph_tool',
    'mcp__code-review-graph__cross_repo_search_tool',
    'mcp__code-review-graph__get_impact_radius_tool',
    'mcp__code-review-graph__get_affected_flows_tool',
    'mcp__code-review-graph__get_review_context_tool',
    'mcp__code-review-graph__detect_changes_tool',
    'mcp__code-review-graph__get_flow_tool',
    'mcp__code-review-graph__find_large_functions_tool',
    'mcp__code-review-graph__get_community_tool',
    'mcp__code-review-graph__get_architecture_overview_tool',
    'mcp__code-review-graph__list_flows_tool',
    'mcp__code-review-graph__list_graph_stats_tool',
  );

  return tools;
}

/**
 * Spawn a scoped Claude agent with --allowedTools instead of --dangerously-skip-permissions.
 *
 * @param {Object} opts
 * @param {string} opts.name - Agent display name
 * @param {string} opts.prompt - Full prompt to send
 * @param {string} opts.sessionId - Session ID for resume support
 * @param {string[]} opts.servicePaths - Absolute paths to service dirs
 * @param {string} opts.taskType - feature|refactor|bug|debug
 * @param {number} [opts.timeoutMinutes=60] - Kill agent after this many minutes
 * @param {boolean} [opts.parallel=false] - Detach process if true
 * @param {string} [opts.logFile] - Path to log file
 * @returns {Promise<{name: string, logPath: string, exitCode: number|null, timedOut: boolean}>}
 */
function spawnScopedAgent({ name, prompt, sessionId, servicePaths, taskType, timeoutMinutes = 60, parallel = false, logFile }) {
  const logPath = logFile || `/tmp/agent-${name}-${Date.now()}.log`;
  const allowedTools = buildScopedTools(servicePaths, taskType);

  const args = ['--print', '--session-id', sessionId];
  for (const tool of allowedTools) {
    args.push('--allowedTools', tool);
  }
  args.push(prompt);

  return new Promise((resolve) => {
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    const child = spawn('claude', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: parallel,
    });

    if (parallel) {
      child.unref();
    }

    child.stdout.pipe(logStream);
    child.stderr.pipe(logStream);

    let timedOut = false;
    const timeoutMs = timeoutMinutes * 60 * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      console.log(`[agent-launcher] ${name} timed out after ${timeoutMinutes}m — sending SIGTERM`);
      child.kill('SIGTERM');
      telegram.sendMessage(`Agent "${name}" timed out after ${timeoutMinutes}m. Killed.`).catch(() => {});
    }, timeoutMs);

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      logStream.end();
      resolve({ name, logPath, exitCode, timedOut });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      logStream.end();
      console.error(`[agent-launcher] ${name} spawn error: ${err.message}`);
      resolve({ name, logPath, exitCode: 1, timedOut: false });
    });
  });
}

/**
 * Spawn multiple agents concurrently. Returns when ALL complete.
 *
 * @param {Array<Object>} agentConfigs - Array of opts for spawnScopedAgent
 * @returns {Promise<Array<{name: string, logPath: string, exitCode: number|null, timedOut: boolean}>>}
 */
function spawnParallelAgents(agentConfigs) {
  return Promise.all(
    agentConfigs.map(cfg => spawnScopedAgent({ ...cfg, parallel: true }))
  );
}

/**
 * Resume an existing agent session with scoped tools.
 *
 * @param {Object} opts
 * @param {string} opts.sessionId - Existing session to resume
 * @param {string} opts.prompt - Follow-up prompt
 * @param {string[]} opts.servicePaths - Paths for tool scoping
 * @param {string} opts.taskType - Task type for tool scoping
 * @returns {Promise<{name: string, logPath: string, exitCode: number|null, timedOut: boolean}>}
 */
function resumeAgent({ sessionId, prompt, servicePaths, taskType, timeoutMinutes = 60, logFile }) {
  const logPath = logFile || `/tmp/agent-resume-${sessionId}-${Date.now()}.log`;
  const allowedTools = buildScopedTools(servicePaths, taskType);

  const args = ['--print', '--resume', sessionId];
  for (const tool of allowedTools) {
    args.push('--allowedTools', tool);
  }
  args.push(prompt);

  return new Promise((resolve) => {
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    const child = spawn('claude', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.pipe(logStream);
    child.stderr.pipe(logStream);

    let timedOut = false;
    const timeoutMs = timeoutMinutes * 60 * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      telegram.sendMessage(`Resumed agent (${sessionId}) timed out after ${timeoutMinutes}m. Killed.`).catch(() => {});
    }, timeoutMs);

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      logStream.end();
      resolve({ name: `resume-${sessionId}`, logPath, exitCode, timedOut });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      logStream.end();
      resolve({ name: `resume-${sessionId}`, logPath, exitCode: 1, timedOut: false });
    });
  });
}

module.exports = { spawnScopedAgent, spawnParallelAgents, resumeAgent, buildScopedTools };
