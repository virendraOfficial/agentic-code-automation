const fs = require('fs');
const path = require('path');

/**
 * Split a task into dependency-wave sub-tasks when 4+ services are affected.
 *
 * Uses the dependency graph to group services into waves:
 *   Wave 1: services with no upstream deps in the affected set (leaf/independent)
 *   Wave 2: services that depend on Wave 1 outputs
 *   Wave N: remaining
 *
 * Each sub-task auto-queues after the previous wave completes.
 *
 * @param {Object} task - { taskId, name, description, subtasks }
 * @param {string[]} affectedServices - list of service names
 * @param {Object} depGraph - { service: [dependencies...] } from dependency-graph.md
 * @returns {Object} { waves: [ { waveNum, subtasks, maxParallel } ], totalAgents }
 */
function splitTask(task, affectedServices, depGraph = {}) {
  if (affectedServices.length < 4) {
    return {
      waves: [{ waveNum: 1, subtasks: task.subtasks || [], maxParallel: affectedServices.length }],
      totalAgents: (task.subtasks || []).length,
      split: false,
    };
  }

  // Build adjacency: which affected services depend on other affected services
  const inDegree = {};
  const edges = {};
  for (const svc of affectedServices) {
    inDegree[svc] = 0;
    edges[svc] = [];
  }

  for (const svc of affectedServices) {
    const deps = depGraph[svc] || [];
    for (const dep of deps) {
      if (affectedServices.includes(dep)) {
        inDegree[svc]++;
        edges[dep].push(svc);
      }
    }
  }

  // Topological sort into waves (Kahn's algorithm)
  const waves = [];
  const remaining = new Set(affectedServices);

  while (remaining.size > 0) {
    // Find all services with 0 in-degree among remaining
    const waveServices = [];
    for (const svc of remaining) {
      if (inDegree[svc] === 0) waveServices.push(svc);
    }

    // If no 0-degree nodes (cycle), dump rest into final wave
    if (waveServices.length === 0) {
      waveServices.push(...remaining);
    }

    const waveNum = waves.length + 1;
    const maxParallel = Math.min(waveServices.length, 4); // max 4 simultaneous

    // Map services to subtasks
    const waveSubtasks = waveServices.map(svc => {
      const existing = (task.subtasks || []).find(st => st.service === svc);
      return existing || { service: svc, scope: `Changes in ${svc}`, parallel: true };
    });

    waves.push({ waveNum, subtasks: waveSubtasks, maxParallel, services: waveServices });

    // Remove wave services and update in-degrees
    for (const svc of waveServices) {
      remaining.delete(svc);
      for (const downstream of (edges[svc] || [])) {
        if (remaining.has(downstream)) {
          inDegree[downstream] = Math.max(0, inDegree[downstream] - 1);
        }
      }
    }
  }

  // Assign agent names per wave
  const waveNames = [
    ['Apollo', 'Athena', 'Hephaestus', 'Hermes'],
    ['Artemis', 'Apollo-2', 'Athena-2', 'Hephaestus-2'],
  ];

  let totalAgents = 0;
  for (let i = 0; i < waves.length; i++) {
    const names = waveNames[i] || waveNames[waveNames.length - 1];
    waves[i].subtasks.forEach((st, j) => {
      st.agent = names[j] || `Agent-W${i + 1}-${j + 1}`;
      st.waveNum = waves[i].waveNum;
      totalAgents++;
    });
  }

  return { waves, totalAgents, split: true };
}

/**
 * Parse dependency-graph.md into a simple { service: [deps] } map.
 */
function parseDependencyGraph(graphPath) {
  const depGraph = {};
  try {
    const content = fs.readFileSync(graphPath, 'utf8');
    let currentService = null;

    for (const line of content.split('\n')) {
      const svcMatch = line.match(/^### ([\w-]+)\s*→/);
      if (svcMatch) {
        currentService = svcMatch[1];
        depGraph[currentService] = [];
        continue;
      }

      if (currentService && line.startsWith('- ')) {
        // Extract service name from "- service-name (description)"
        const depMatch = line.match(/^- ([\w-]+)/);
        if (depMatch) depGraph[currentService].push(depMatch[1]);
      }

      // Reset on next heading
      if (line.startsWith('## ') && !line.startsWith('### ')) {
        currentService = null;
      }
    }
  } catch (e) {
    // No graph file — return empty
  }

  return depGraph;
}

module.exports = { splitTask, parseDependencyGraph };
