'use strict';

/**
 * Pure keyword-based impact detector — no Claude needed, <50ms.
 * Matches task text -> services, traces downstream, detects task type, builds waves.
 */

function detectTaskType(textLower) {
  if (/\b(hotfix|p0|urgent|production down|critical)\b/.test(textLower)) return 'hotfix';
  if (/\b(bug|fix|issue|not working|not triggered|broken|failing|error|missing|null|incorrect)\b/.test(textLower)) return 'bug';
  if (/\b(refactor|cleanup|optimize|migrate|performance|tech debt)\b/.test(textLower)) return 'refactor';
  return 'feature';
}

/**
 * Parse keyword-to-service-map.md into { keyword: serviceName[] }
 * Expected format: `| keyword | service1, service2 |` or `- **keyword** -> service1, service2`
 */
function parseKeywordMap(mdContent) {
  const map = {};
  if (!mdContent) return map;

  for (const line of mdContent.split('\n')) {
    // Table format: | keyword | services |
    const tableMatch = line.match(/^\|\s*(.+?)\s*\|\s*(.+?)\s*\|/);
    if (tableMatch && !tableMatch[1].includes('---')) {
      const keyword = tableMatch[1].trim().toLowerCase();
      if (keyword === 'keyword' || keyword === 'keywords') continue; // header
      const services = tableMatch[2].split(/[,;]/).map(s => s.trim()).filter(Boolean);
      if (services.length) map[keyword] = services;
      continue;
    }
    // List format: - **keyword** -> services
    const listMatch = line.match(/[-*]\s*\*?\*?(.+?)\*?\*?\s*[-=:>]+\s*(.+)/);
    if (listMatch) {
      const keyword = listMatch[1].trim().toLowerCase();
      const services = listMatch[2].split(/[,;]/).map(s => s.trim()).filter(Boolean);
      if (services.length) map[keyword] = services;
    }
  }
  return map;
}

/**
 * Parse dependency-graph.md into { service: downstreamServices[] }
 * Expected format: `service -> dep1, dep2` or table `| service | depends on |`
 */
function parseDependencyGraph(mdContent) {
  const graph = {}; // service -> services it feeds INTO (downstream)
  if (!mdContent) return graph;

  for (const line of mdContent.split('\n')) {
    // Arrow format: serviceA -> serviceB, serviceC
    const arrowMatch = line.match(/^\s*[-*]?\s*(.+?)\s*(?:->|-->|=>)\s*(.+)/);
    if (arrowMatch) {
      const src = arrowMatch[1].replace(/\*\*/g, '').trim();
      const targets = arrowMatch[2].split(/[,;]/).map(s => s.replace(/\*\*/g, '').trim()).filter(Boolean);
      if (!graph[src]) graph[src] = [];
      graph[src].push(...targets);
      continue;
    }
    // Table format: | service | depends_on |
    const tableMatch = line.match(/^\|\s*(.+?)\s*\|\s*(.+?)\s*\|/);
    if (tableMatch && !tableMatch[1].includes('---')) {
      const svc = tableMatch[1].trim();
      const deps = tableMatch[2].split(/[,;]/).map(s => s.trim()).filter(Boolean);
      if (svc.toLowerCase() === 'service' || svc.toLowerCase() === 'name') continue;
      // Reverse: if A depends on B, then B's downstream includes A
      for (const dep of deps) {
        if (!graph[dep]) graph[dep] = [];
        graph[dep].push(svc);
      }
    }
  }
  return graph;
}

/**
 * Trace downstream: given affected services, find all ripple-affected services
 */
function traceDownstream(affectedServices, depGraph, maxDepth = 3) {
  const visited = new Set(affectedServices);
  let frontier = [...affectedServices];

  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const next = [];
    for (const svc of frontier) {
      for (const downstream of (depGraph[svc] || [])) {
        if (!visited.has(downstream)) {
          visited.add(downstream);
          next.push(downstream);
        }
      }
    }
    frontier = next;
  }

  return [...visited];
}

/**
 * Build dependency waves using Kahn's algorithm (topological sort).
 * Returns array of waves, each wave = array of services that can run in parallel.
 */
function buildWaves(services, depGraph) {
  if (services.length <= 1) return [services];

  // Build in-degree map for the subgraph of affected services
  const svcSet = new Set(services);
  const inDegree = {};
  const adjList = {};

  for (const svc of services) {
    inDegree[svc] = 0;
    adjList[svc] = [];
  }

  // For each service, check if any of its dependencies are also in our set
  for (const svc of services) {
    const downstream = depGraph[svc] || [];
    for (const dep of downstream) {
      if (svcSet.has(dep)) {
        adjList[svc].push(dep);
        inDegree[dep] = (inDegree[dep] || 0) + 1;
      }
    }
  }

  // Kahn's algorithm
  const waves = [];
  let remaining = new Set(services);

  while (remaining.size > 0) {
    // Find all nodes with in-degree 0 in remaining
    const wave = [];
    for (const svc of remaining) {
      if ((inDegree[svc] || 0) === 0) wave.push(svc);
    }

    // If no zero in-degree found (cycle), just dump remaining into one wave
    if (wave.length === 0) {
      waves.push([...remaining]);
      break;
    }

    waves.push(wave);

    // Remove wave nodes, decrement in-degrees
    for (const svc of wave) {
      remaining.delete(svc);
      for (const dep of (adjList[svc] || [])) {
        inDegree[dep] = Math.max(0, (inDegree[dep] || 0) - 1);
      }
    }
  }

  return waves;
}

/**
 * Main entry: detect impact from task text.
 * @param {string} text - task title + description
 * @param {object|string} registry - registry.json content (object or string)
 * @param {string} keywordMapMd - keyword-to-service-map.md content
 * @param {string} depGraphMd - dependency-graph.md content
 * @returns {{ taskType, directServices, allAffected, waves, confidence }}
 */
function detectImpact(text, registry, keywordMapMd, depGraphMd) {
  const start = Date.now();
  const textLower = (text || '').toLowerCase();

  // 1. Detect task type
  const taskType = detectTaskType(textLower);

  // 2. Parse keyword map, match against text
  const keywordMap = parseKeywordMap(keywordMapMd);
  const directServices = new Set();

  for (const [keyword, services] of Object.entries(keywordMap)) {
    if (textLower.includes(keyword.toLowerCase())) {
      services.forEach(s => directServices.add(s));
    }
  }

  // 3. Also match against registry service names/dirs
  const reg = typeof registry === 'string' ? JSON.parse(registry) : (registry || {});
  const registryServices = reg.services || reg;
  if (typeof registryServices === 'object') {
    for (const [svcName, svcInfo] of Object.entries(registryServices)) {
      const dir = svcInfo?.dir || svcInfo?.directory || svcName;
      if (textLower.includes(svcName.toLowerCase()) || textLower.includes(dir.toLowerCase())) {
        directServices.add(svcName);
      }
    }
  }

  // 4. Trace downstream
  const depGraph = parseDependencyGraph(depGraphMd);
  const allAffected = traceDownstream([...directServices], depGraph);

  // 5. Build waves
  const waves = buildWaves(allAffected, depGraph);

  // 6. Confidence
  const confidence = directServices.size === 0 ? 'none'
    : directServices.size <= 2 ? 'high'
    : 'medium';

  const elapsed = Date.now() - start;
  console.log(`[impact] ${directServices.size} direct, ${allAffected.length} total, ${waves.length} waves, type=${taskType} (${elapsed}ms)`);

  return {
    taskType,
    directServices: [...directServices],
    allAffected,
    waves,
    confidence,
    elapsedMs: elapsed,
  };
}

module.exports = { detectImpact, detectTaskType, traceDownstream, buildWaves, parseKeywordMap, parseDependencyGraph };
