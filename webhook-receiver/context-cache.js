'use strict';
const fs = require('fs');
const path = require('path');

const SERVICES_MAP_DIR = path.join(process.env.HOME, '.claude/plugins/skills/team-lead/services-map');
const MEMORY_DIR = path.join(process.env.HOME, '.claude/plugins/skills/team-lead/memory');

// Files to cache — relative paths resolved against known dirs
const CACHE_FILES = {
  'registry.json':                  path.join(SERVICES_MAP_DIR, 'registry.json'),
  'keyword-to-service-map.md':     path.join(SERVICES_MAP_DIR, 'keyword-to-service-map.md'),
  'dependency-graph.md':           path.join(SERVICES_MAP_DIR, 'dependency-graph.md'),
  'api-endpoint-index.md':         path.join(SERVICES_MAP_DIR, 'api-endpoint-index.md'),
  'contract-registry.md':          path.join(SERVICES_MAP_DIR, 'contract-registry.md'),
  'field-catalog.md':              path.join(SERVICES_MAP_DIR, 'field-catalog.md'),
  'data-source-discovery.md':      path.join(SERVICES_MAP_DIR, 'data-source-discovery.md'),
  'pattern-library.md':            path.join(process.env.HOME, '.claude/plugins/skills/team-lead/pattern-library.md'),
  'agent-performance-scores.md':   path.join(MEMORY_DIR, 'agent-performance-scores.md'),
  'structured-evolution-index.md': path.join(MEMORY_DIR, 'structured-evolution-index.md'),
};

const cache = {};       // { filename: { content, loadedAt, size } }
const watchers = {};    // { filename: FSWatcher }

function readFile(filename) {
  const filePath = CACHE_FILES[filename];
  if (!filePath || !fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

function loadOne(filename) {
  const content = readFile(filename);
  if (content !== null) {
    cache[filename] = { content, loadedAt: Date.now(), size: Buffer.byteLength(content) };
  }
  return content;
}

function loadCache() {
  let loaded = 0;
  let totalBytes = 0;

  for (const filename of Object.keys(CACHE_FILES)) {
    const content = loadOne(filename);
    if (content !== null) {
      loaded++;
      totalBytes += Buffer.byteLength(content);
    }

    // Hot-reload via fs.watch
    const filePath = CACHE_FILES[filename];
    if (fs.existsSync(filePath) && !watchers[filename]) {
      try {
        watchers[filename] = fs.watch(filePath, { persistent: false }, () => {
          const prev = cache[filename]?.size || 0;
          loadOne(filename);
          const now = cache[filename]?.size || 0;
          console.log(`[cache] Hot-reloaded ${filename} (${prev} -> ${now} bytes)`);
        });
      } catch (e) {
        // fs.watch can fail on some filesystems — non-fatal
      }
    }
  }

  console.log(`[cache] Loaded ${loaded}/${Object.keys(CACHE_FILES).length} files (${(totalBytes / 1024).toFixed(1)} KB)`);
  return { loaded, totalBytes };
}

function getCache(filename) {
  return cache[filename] || null;
}

function getCacheStatus() {
  const entries = {};
  for (const filename of Object.keys(CACHE_FILES)) {
    const entry = cache[filename];
    entries[filename] = entry
      ? { loaded: true, size: entry.size, loadedAt: entry.loadedAt }
      : { loaded: false };
  }
  return entries;
}

function registerCacheRoutes(app) {
  // GET /api/cache/:filename — single file
  app.get('/api/cache/:filename', (req, res) => {
    const entry = getCache(req.params.filename);
    if (!entry) return res.status(404).json({ ok: false, error: `${req.params.filename} not in cache` });
    res.json({ ok: true, filename: req.params.filename, content: entry.content, loadedAt: entry.loadedAt });
  });

  // POST /api/cache/batch — multiple files { filenames: ["a.md","b.md"] }
  app.post('/api/cache/batch', (req, res) => {
    const { filenames } = req.body;
    if (!Array.isArray(filenames)) return res.status(400).json({ ok: false, error: 'filenames array required' });
    const results = {};
    for (const f of filenames) {
      const entry = getCache(f);
      results[f] = entry ? { content: entry.content, loadedAt: entry.loadedAt } : null;
    }
    res.json({ ok: true, results });
  });

  // GET /api/cache — status of all cached files
  app.get('/api/cache', (req, res) => {
    res.json({ ok: true, files: getCacheStatus() });
  });
}

module.exports = { loadCache, getCache, getCacheStatus, registerCacheRoutes, CACHE_FILES };
