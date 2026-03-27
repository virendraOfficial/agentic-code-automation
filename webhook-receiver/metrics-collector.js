const fs = require('fs');
const path = require('path');

const METRICS_DIR = path.join(process.env.HOME, '.claude/task-queue/metrics');
const METRICS_FILE = path.join(METRICS_DIR, 'metrics.json');
const MAX_ENTRIES = 500;

class MetricsCollector {
  constructor(taskId) {
    this.taskId = taskId;
    this.startTime = Date.now();
    this.data = {
      taskId,
      startedAt: new Date().toISOString(),
      phase: null,
      type: null,
      services: [],
      agents: [],
      prometheusRounds: 0,
      issues: { P0: 0, P1: 0, P2: 0, P3: 0 },
      verdict: null,
      prs: [],
      estimatedTokens: 0,
      durationMs: null,
      completedAt: null,
    };
  }

  setPhase(name) {
    this.data.phase = name;
  }

  addAgent(name) {
    if (!this.data.agents.includes(name)) {
      this.data.agents.push(name);
    }
  }

  setType(type) {
    this.data.type = type;
  }

  setServices(services) {
    this.data.services = Array.isArray(services) ? services : [services];
  }

  addPrometheusRound() {
    this.data.prometheusRounds++;
  }

  addIssue(severity) {
    const key = severity.toUpperCase();
    if (this.data.issues[key] != null) {
      this.data.issues[key]++;
    }
  }

  setVerdict(verdict) {
    this.data.verdict = verdict;
  }

  addPR(url) {
    if (!this.data.prs.includes(url)) {
      this.data.prs.push(url);
    }
  }

  estimateTokens(chars) {
    // rough estimate: 1 token ~ 4 chars
    this.data.estimatedTokens += Math.ceil(chars / 4);
  }

  complete() {
    this.data.durationMs = Date.now() - this.startTime;
    this.data.completedAt = new Date().toISOString();
    this._persist();
    return this.data;
  }

  _persist() {
    try {
      if (!fs.existsSync(METRICS_DIR)) {
        fs.mkdirSync(METRICS_DIR, { recursive: true });
      }

      let entries = [];
      if (fs.existsSync(METRICS_FILE)) {
        try {
          entries = JSON.parse(fs.readFileSync(METRICS_FILE, 'utf8'));
        } catch (e) {
          entries = [];
        }
      }

      entries.push(this.data);

      // keep last MAX_ENTRIES
      if (entries.length > MAX_ENTRIES) {
        entries = entries.slice(entries.length - MAX_ENTRIES);
      }

      fs.writeFileSync(METRICS_FILE, JSON.stringify(entries, null, 2));
    } catch (err) {
      console.error(`[metrics] Persist failed: ${err.message}`);
    }
  }
}

// Active collectors by taskId
const collectors = {};

function getOrCreate(taskId) {
  if (!collectors[taskId]) {
    collectors[taskId] = new MetricsCollector(taskId);
  }
  return collectors[taskId];
}

function get(taskId) {
  return collectors[taskId] || null;
}

function remove(taskId) {
  delete collectors[taskId];
}

module.exports = { MetricsCollector, getOrCreate, get, remove };
