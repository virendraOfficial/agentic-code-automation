'use strict';
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const TASK_QUEUE_DIR = config.paths.taskQueue;

// Known org registry — maps name variations to canonical org entry
// Grows as new clients onboard. Keys are lowercase for matching.
const ORG_REGISTRY = {
  'jspl': { name: 'JSPL Patratu', canonical: 'jspl_patratu' },
  'jspl patratu': { name: 'JSPL Patratu', canonical: 'jspl_patratu' },
  'yellow diamond': { name: 'Yellow Diamond', canonical: 'yellow_diamond' },
  'yd': { name: 'Yellow Diamond', canonical: 'yellow_diamond' },
  'ms agarwal': { name: 'MS Agarwal', canonical: 'ms_agarwal' },
  'ms agarwal fo': { name: 'MS Agarwal', canonical: 'ms_agarwal' },
  'fena': { name: 'Fena', canonical: 'fena' },
  'welspun': { name: 'Welspun', canonical: 'welspun' },
  'jubilant': { name: 'Jubilant Ingrevia', canonical: 'jubilant' },
  'meil': { name: 'MEIL', canonical: 'meil' },
  'opil': { name: 'OPIL', canonical: 'opil' },
  'luminous': { name: 'Luminous', canonical: 'luminous' },
  'isrpl': { name: 'ISRPL', canonical: 'isrpl' },
  'ttk prestige': { name: 'TTK Prestige', canonical: 'ttk_prestige' },
  'wonderchef': { name: 'Wonderchef', canonical: 'wonderchef' },
  'hyva': { name: 'Hyva Group', canonical: 'hyva' },
  'rashmi': { name: 'Rashmi Metallics', canonical: 'rashmi' },
  'surya roshni': { name: 'Surya Roshni', canonical: 'surya_roshni' },
  'vmart': { name: 'V-Mart', canonical: 'vmart' },
  'v-mart': { name: 'V-Mart', canonical: 'vmart' },
  'kerakoll': { name: 'Kerakoll', canonical: 'kerakoll' },
  'fosroc': { name: 'Fosroc-Saint Gobin', canonical: 'fosroc' },
  'modicare': { name: 'Modicare', canonical: 'modicare' },
  'cj darcl': { name: 'CJ Darcl', canonical: 'cjdarcl' },
  'darcl': { name: 'CJ Darcl', canonical: 'cjdarcl' },
  'me & moms': { name: 'Me & Moms', canonical: 'me_n_moms' },
  'me and moms': { name: 'Me & Moms', canonical: 'me_n_moms' },
  'jindal saw': { name: 'Jindal Saw', canonical: 'jindal_saw' },
  'npl': { name: 'NPL', canonical: 'npl' },
  'kpml': { name: 'KPML', canonical: 'kpml' },
};

// Entity ID patterns
const ENTITY_PATTERNS = {
  indentId:     /\b(IND-[\w-]+)\b/gi,
  orderId:      /\b(ORD-[\w-]+|SO-[\w-]+|FRSO\d+)\b/gi,
  shipmentId:   /\b(SHP-[\w-]+|LSM-[\w-]+|FL\d{7})\b/gi,
  vehicleId:    /\b([A-Z]{2}-?\d{2}-?[A-Z]{1,2}-?\d{4})\b/g,
  phoneNumber:  /(\+91[\s-]?\d{5}[\s-]?\d{5})\b/g,
  billId:       /\b(BILL-[\w-]+|INV-[\w-]+)\b/gi,
  consignment:  /\b(CN-[\w-]+)\b/gi,
  vrId:         /\b(VR-[\w-]+)\b/gi,
  doNumber:     /\bDO[:\s#]*(\d{10})\b/gi,
};

// Environment keywords
const ENV_KEYWORDS = {
  production: ['production', 'prod', 'live', 'customer reported', 'client reported'],
  staging:    ['staging', 'stage', 'uat', 'pre-prod'],
  qa:         ['qa', 'test', 'testing', 'qa org', 'demo'],
};

async function extractOrgContext(task) {
  const fullText = [
    task.name || '',
    task.description || task.text_content || '',
    ...(task.tags || []).map(t => t.name || t || ''),
    task.list?.name || task.list || '',
    task.folder?.name || '',
  ].join(' ').toLowerCase();

  const context = {
    taskId: task.id || task.taskId,
    extractedAt: Date.now(),
    org: null,
    environment: 'unknown',
    entityIds: {},
    confidence: 'low',
    needsClarification: [],
  };

  // 1. Detect environment
  for (const [env, keywords] of Object.entries(ENV_KEYWORDS)) {
    if (keywords.some(kw => fullText.includes(kw))) {
      context.environment = env;
      break;
    }
  }

  // 2. Detect org from task text + list name
  for (const [keyword, orgEntry] of Object.entries(ORG_REGISTRY)) {
    if (fullText.includes(keyword)) {
      context.org = orgEntry;
      context.confidence = 'high';
      break;
    }
  }

  // 3. Check ClickUp custom fields
  if (!context.org && task.custom_fields) {
    const fields = Array.isArray(task.custom_fields) ? task.custom_fields : [];
    const clientField = fields.find(f =>
      ['client', 'org', 'customer', 'organisation'].includes((f.name || '').toLowerCase())
    );
    if (clientField?.value) {
      const val = (typeof clientField.value === 'string' ? clientField.value : '').toLowerCase();
      const match = Object.entries(ORG_REGISTRY).find(([kw]) => val.includes(kw));
      if (match) {
        context.org = match[1];
        context.confidence = 'high';
      }
    }
  }

  // 4. Check parent task
  if (!context.org && task.parent) {
    try {
      const { data: parent } = await axios.get(
        `https://api.clickup.com/api/v2/task/${task.parent}`,
        { headers: { Authorization: config.clickup.apiToken }, timeout: 5000 }
      );
      const parentText = [parent.name || '', parent.description || ''].join(' ').toLowerCase();
      for (const [keyword, orgEntry] of Object.entries(ORG_REGISTRY)) {
        if (parentText.includes(keyword)) {
          context.org = orgEntry;
          context.confidence = 'medium';
          break;
        }
      }
    } catch (e) { /* parent fetch failed, continue */ }
  }

  // 5. Extract entity IDs
  const descText = (task.description || task.text_content || '') + ' ' + (task.name || '');
  for (const [entityType, pattern] of Object.entries(ENTITY_PATTERNS)) {
    const matches = [...descText.matchAll(pattern)].map(m => m[1]);
    if (matches.length > 0) {
      context.entityIds[entityType] = [...new Set(matches)];
    }
  }

  // 6. Extract structured remarks (key: value pairs in task description)
  const remarks = {};
  const plainText = task.text_content || task.description || '';
  const remarksMatch = plainText.match(/remarks?:?\s*\n([\s\S]*?)(?:\n\n|\n(?=[A-Z][a-z])|$)/i);
  if (remarksMatch) {
    const lines = remarksMatch[1].split('\n');
    for (const line of lines) {
      const kv = line.match(/^\s*([\w-]+)\s*:\s*(.+)$/);
      if (kv) {
        remarks[kv[1].toLowerCase().replace(/-/g, '_')] = kv[2].trim();
      }
    }
  }
  context.remarks = remarks;

  // Pre-fill dataSource if specified in remarks
  if (remarks.data_source) {
    context.dataSource = {
      source: remarks.data_source,
      endpoint: remarks.endpoint || null,
      keyFields: remarks.key_fields ? remarks.key_fields.split(',').map(f => f.trim()) : [],
      aggregation: remarks.aggregation || null,
      fromRemarks: true,
    };
  }

  // 7. Identify missing info
  if (!context.org) context.needsClarification.push('Which client/org is affected?');
  if (context.environment === 'unknown') context.needsClarification.push('Is this production or staging?');
  if (Object.keys(context.entityIds).length === 0) context.needsClarification.push('What are the entity IDs? (order, shipment, indent, etc.)');

  return context;
}

function saveOrgContext(taskId, context) {
  const dir = path.join(TASK_QUEUE_DIR, 'org-context');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${taskId}.json`), JSON.stringify(context, null, 2));
}

function getOrgContext(taskId) {
  const filePath = path.join(TASK_QUEUE_DIR, 'org-context', `${taskId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function registerOrgContextRoutes(app) {
  app.get('/api/org-context/:taskId', (req, res) => {
    const ctx = getOrgContext(req.params.taskId);
    if (!ctx) return res.status(404).json({ error: 'No org context for this task' });
    res.json(ctx);
  });

  app.post('/api/org-context/:taskId', (req, res) => {
    const existing = getOrgContext(req.params.taskId) || { taskId: req.params.taskId };
    const updated = { ...existing, ...req.body, updatedAt: Date.now() };
    saveOrgContext(req.params.taskId, updated);
    res.json(updated);
  });
}

module.exports = { extractOrgContext, saveOrgContext, getOrgContext, registerOrgContextRoutes, ORG_REGISTRY };
