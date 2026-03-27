const { spawn } = require('child_process');
const state = require('./state-manager');
const telegram = require('./telegram');

const MAX_RAW_OUTPUT = 2000;

/**
 * Run tests in a service directory. Parses output from common frameworks.
 *
 * @param {string} servicePath - Absolute path to service directory
 * @param {string} testCommand - Shell command to run (e.g. "npm test", "./gradlew test")
 * @param {number} [timeoutMs=300000] - Kill test after this many ms (default 5min)
 * @returns {Promise<{passed: boolean, exitCode: number, summary: string, rawOutput: string, service: string}>}
 */
function runTests(servicePath, testCommand, timeoutMs = 300000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawn('bash', ['-c', testCommand], {
      cwd: servicePath,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });

    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', (data) => { stderr += data.toString(); });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.on('close', (exitCode) => {
      clearTimeout(timer);

      const fullOutput = stdout + '\n' + stderr;
      const summary = parseTestOutput(fullOutput);
      const rawOutput = fullOutput.length > MAX_RAW_OUTPUT
        ? fullOutput.slice(-MAX_RAW_OUTPUT)
        : fullOutput;

      const passed = !timedOut && exitCode === 0;

      if (timedOut) {
        summary.note = `Test timed out after ${timeoutMs / 1000}s`;
      }

      resolve({
        passed,
        exitCode: timedOut ? -1 : exitCode,
        summary: formatSummary(summary),
        rawOutput,
        service: servicePath,
      });
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        passed: false,
        exitCode: 1,
        summary: `Spawn error: ${err.message}`,
        rawOutput: err.message,
        service: servicePath,
      });
    });
  });
}

/**
 * Parse test output from common frameworks (Jest, JUnit/Gradle, pytest).
 */
function parseTestOutput(output) {
  const result = { framework: 'unknown', tests: 0, passed: 0, failed: 0, skipped: 0, note: '' };

  // Jest: Tests: X passed, Y failed, Z total
  const jestMatch = output.match(/Tests:\s+(?:(\d+) passed)?[,\s]*(?:(\d+) failed)?[,\s]*(\d+) total/);
  if (jestMatch) {
    result.framework = 'jest';
    result.passed = parseInt(jestMatch[1] || '0', 10);
    result.failed = parseInt(jestMatch[2] || '0', 10);
    result.tests = parseInt(jestMatch[3], 10);
    return result;
  }

  // JUnit/Gradle: X tests completed, Y failed
  const gradleMatch = output.match(/(\d+)\s+tests?\s+completed?,\s+(\d+)\s+failed/);
  if (gradleMatch) {
    result.framework = 'junit';
    result.tests = parseInt(gradleMatch[1], 10);
    result.failed = parseInt(gradleMatch[2], 10);
    result.passed = result.tests - result.failed;
    return result;
  }

  // Gradle BUILD SUCCESSFUL / BUILD FAILED
  if (output.includes('BUILD SUCCESSFUL')) {
    result.framework = 'gradle';
    result.note = 'BUILD SUCCESSFUL';
    return result;
  }
  if (output.includes('BUILD FAILED')) {
    result.framework = 'gradle';
    result.note = 'BUILD FAILED';
    result.failed = 1;
    return result;
  }

  // pytest: X passed, Y failed in Zs
  const pytestMatch = output.match(/(\d+)\s+passed(?:,\s+(\d+)\s+failed)?/);
  if (pytestMatch) {
    result.framework = 'pytest';
    result.passed = parseInt(pytestMatch[1], 10);
    result.failed = parseInt(pytestMatch[2] || '0', 10);
    result.tests = result.passed + result.failed;
    return result;
  }

  // Maven: Tests run: X, Failures: Y, Errors: Z, Skipped: W
  const mvnMatch = output.match(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)/);
  if (mvnMatch) {
    result.framework = 'maven';
    result.tests = parseInt(mvnMatch[1], 10);
    result.failed = parseInt(mvnMatch[2], 10) + parseInt(mvnMatch[3], 10);
    result.skipped = parseInt(mvnMatch[4], 10);
    result.passed = result.tests - result.failed - result.skipped;
    return result;
  }

  return result;
}

function formatSummary(parsed) {
  if (parsed.note && parsed.tests === 0) return `[${parsed.framework}] ${parsed.note}`;
  const parts = [`[${parsed.framework}]`];
  if (parsed.tests > 0) parts.push(`${parsed.tests} tests`);
  if (parsed.passed > 0) parts.push(`${parsed.passed} passed`);
  if (parsed.failed > 0) parts.push(`${parsed.failed} FAILED`);
  if (parsed.skipped > 0) parts.push(`${parsed.skipped} skipped`);
  if (parsed.note) parts.push(parsed.note);
  return parts.join(', ');
}

/**
 * Register test API routes on the Express app.
 */
function registerTestRoutes(app) {
  // POST /api/test/run — run tests for a service, save result, alert on failure
  app.post('/api/test/run', async (req, res) => {
    const { servicePath, testCommand, taskId } = req.body;
    if (!servicePath || !testCommand) {
      return res.status(400).json({ ok: false, error: 'servicePath and testCommand required' });
    }

    try {
      const result = await runTests(servicePath, testCommand);

      // Save to state if taskId provided
      if (taskId) {
        const serviceName = servicePath.split('/').pop();
        state.updateAgentState(taskId, `test-${serviceName}`, {
          status: result.passed ? 'passed' : 'failed',
          summary: result.summary,
          exitCode: result.exitCode,
          ranAt: new Date().toISOString(),
        });
      }

      // Alert on failure
      if (!result.passed) {
        const svc = servicePath.split('/').pop();
        telegram.sendMessage(
          `Test FAILED: ${svc}\n${result.summary}\n\nLast output:\n\`\`\`\n${result.rawOutput.slice(-500)}\n\`\`\``
        ).catch(() => {});
      }

      res.json({ ok: true, result });
    } catch (err) {
      console.error(`[test-runner] Error: ${err.message}`);
      res.status(500).json({ ok: false, error: err.message });
    }
  });
}

module.exports = { runTests, registerTestRoutes };
