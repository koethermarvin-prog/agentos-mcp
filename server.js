/**
 * AgentOS MCP Server — Remote Tool Server fuer Claude Code
 *
 * Laeuft auf Hostinger KVM 2 (srv1488555.hstgr.cloud)
 * Bietet Tools: agentOS data access, web scraping, file storage, webhooks
 */

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { randomUUID } from 'crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import dotenv from 'dotenv';

dotenv.config();

// Phase 1 modules
import { callClaude, getBusinessContext } from './claude.js';
import { runAgent, runTaskTemplate } from './agent-runner.js';
import { initScheduler, getSchedules, getScheduleLog, updateSchedule, addSchedule, deleteSchedule, runScheduleNow } from './scheduler.js';
import { processWebhook, getResponseQueue, approveResponse, getWebhookRoutes, updateWebhookRoutes, initWebhookRoutes } from './webhook-processor.js';

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.MCP_API_KEY || 'change-me-in-production';
const DATA_DIR = process.env.DATA_DIR || '/opt/mcp-server/data';

// Ensure data directory exists
if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

// Middleware
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Auth middleware
function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ============================================================
// MCP Protocol — SSE Transport (Streamable HTTP)
// ============================================================

// Active SSE sessions
const sessions = new Map();

// Tool definitions
const TOOLS = [
  {
    name: 'server_status',
    description: 'Zeigt den Status des MCP-Servers (Uptime, Memory, Disk)',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'data_read',
    description: 'Liest eine JSON-Datendatei vom Server (z.B. crm, agents, tasks)',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'Dateiname ohne .json (z.B. "crm", "agents", "tasks")' },
      },
      required: ['filename'],
    },
  },
  {
    name: 'data_write',
    description: 'Schreibt Daten in eine JSON-Datei auf dem Server',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'Dateiname ohne .json' },
        data: { description: 'Die zu speichernden Daten (JSON)' },
      },
      required: ['filename', 'data'],
    },
  },
  {
    name: 'data_list',
    description: 'Listet alle verfuegbaren Datendateien auf dem Server',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'web_fetch',
    description: 'Fetcht eine URL und gibt den Inhalt zurueck (Text oder JSON)',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Die URL die gefetcht werden soll' },
        method: { type: 'string', enum: ['GET', 'POST'], default: 'GET' },
        headers: { type: 'object', description: 'Optional: HTTP Headers' },
        body: { type: 'string', description: 'Optional: Request Body fuer POST' },
      },
      required: ['url'],
    },
  },
  {
    name: 'shell_exec',
    description: 'Fuehrt einen Shell-Befehl auf dem Server aus (eingeschraenkt auf sichere Befehle)',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Der auszufuehrende Befehl' },
      },
      required: ['command'],
    },
  },
];

// Tool execution
async function executeTool(name, args) {
  switch (name) {
    case 'server_status': {
      const uptime = process.uptime();
      const mem = process.memoryUsage();
      const { execSync } = await import('child_process');
      const disk = execSync('df -h / | tail -1').toString().trim();
      const loadAvg = execSync('cat /proc/loadavg').toString().trim();
      return {
        uptime: `${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m`,
        memory: {
          heapUsed: `${Math.round(mem.heapUsed / 1024 / 1024)}MB`,
          rss: `${Math.round(mem.rss / 1024 / 1024)}MB`,
        },
        disk,
        loadAvg,
        nodeVersion: process.version,
        platform: process.platform,
      };
    }

    case 'data_read': {
      const filepath = join(DATA_DIR, `${args.filename}.json`);
      if (!existsSync(filepath)) {
        return { error: `Datei ${args.filename}.json nicht gefunden` };
      }
      const content = readFileSync(filepath, 'utf-8');
      return JSON.parse(content);
    }

    case 'data_write': {
      const filepath = join(DATA_DIR, `${args.filename}.json`);
      writeFileSync(filepath, JSON.stringify(args.data, null, 2), 'utf-8');
      return { success: true, filename: `${args.filename}.json`, size: JSON.stringify(args.data).length };
    }

    case 'data_list': {
      const files = readdirSync(DATA_DIR).filter(f => f.endsWith('.json'));
      return {
        files: files.map(f => {
          const stat = readFileSync(join(DATA_DIR, f), 'utf-8');
          return { name: f, size: stat.length, entries: Array.isArray(JSON.parse(stat)) ? JSON.parse(stat).length : 'object' };
        }),
      };
    }

    case 'web_fetch': {
      try {
        const opts = {
          method: args.method || 'GET',
          headers: args.headers || {},
        };
        if (args.body) opts.body = args.body;
        const response = await fetch(args.url, opts);
        const contentType = response.headers.get('content-type') || '';
        let data;
        if (contentType.includes('json')) {
          data = await response.json();
        } else {
          data = await response.text();
          if (data.length > 10000) data = data.substring(0, 10000) + '\n... (truncated)';
        }
        return { status: response.status, contentType, data };
      } catch (err) {
        return { error: err.message };
      }
    }

    case 'shell_exec': {
      const ALLOWED = ['ls', 'cat', 'df', 'free', 'uptime', 'whoami', 'date', 'pm2', 'node', 'npm', 'ufw', 'systemctl', 'nginx', 'curl', 'wget', 'dig', 'ping', 'head', 'tail', 'wc', 'du', 'find'];
      const cmd = args.command.trim();
      const baseCmd = cmd.split(/\s+/)[0];
      if (!ALLOWED.some(a => baseCmd === a || baseCmd.endsWith('/' + a))) {
        return { error: `Befehl "${baseCmd}" nicht erlaubt. Erlaubt: ${ALLOWED.join(', ')}` };
      }
      try {
        const { execSync } = await import('child_process');
        const output = execSync(cmd, { timeout: 15000, maxBuffer: 1024 * 1024 }).toString();
        return { output: output.length > 5000 ? output.substring(0, 5000) + '\n... (truncated)' : output };
      } catch (err) {
        return { error: err.message, stderr: err.stderr?.toString() };
      }
    }

    default:
      return { error: `Unbekanntes Tool: ${name}` };
  }
}

// ============================================================
// MCP SSE Endpoint (Streamable HTTP Transport)
// ============================================================

// POST /mcp — Main MCP endpoint (JSON-RPC over HTTP with SSE)
app.post('/mcp', authMiddleware, async (req, res) => {
  const message = req.body;

  // Handle JSON-RPC request
  if (message.method === 'initialize') {
    return res.json({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'agentOS-mcp', version: '1.0.0' },
      },
    });
  }

  if (message.method === 'tools/list') {
    return res.json({
      jsonrpc: '2.0',
      id: message.id,
      result: { tools: TOOLS },
    });
  }

  if (message.method === 'tools/call') {
    const { name, arguments: args } = message.params;
    try {
      const result = await executeTool(name, args || {});
      return res.json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        },
      });
    } catch (err) {
      return res.json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: `Error: ${err.message}` }],
          isError: true,
        },
      });
    }
  }

  // Notifications (no response needed)
  if (message.method === 'notifications/initialized') {
    return res.status(204).send();
  }

  return res.status(400).json({ error: `Unknown method: ${message.method}` });
});

// GET /mcp — SSE endpoint for server-initiated messages
app.get('/mcp', authMiddleware, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const sessionId = randomUUID();
  sessions.set(sessionId, res);

  // Send session ID
  res.write(`event: endpoint\ndata: /mcp?session=${sessionId}\n\n`);

  req.on('close', () => {
    sessions.delete(sessionId);
  });
});

// ============================================================
// REST API Endpoints (zusaetzlich zu MCP)
// ============================================================

// Health check (no auth needed)
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    server: 'agentOS-mcp',
    version: '1.0.0',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// Webhook receiver (WhatsApp, Email etc.)
app.post('/webhook/:channel', authMiddleware, (req, res) => {
  const { channel } = req.params;
  const payload = req.body;

  // Store webhook event
  const eventsFile = join(DATA_DIR, 'webhook-events.json');
  let events = [];
  if (existsSync(eventsFile)) {
    events = JSON.parse(readFileSync(eventsFile, 'utf-8'));
  }
  events.push({
    id: randomUUID(),
    channel,
    payload,
    receivedAt: new Date().toISOString(),
  });
  // Keep last 500 events
  if (events.length > 500) events = events.slice(-500);
  writeFileSync(eventsFile, JSON.stringify(events, null, 2), 'utf-8');

  // Notify SSE clients
  for (const [, sseRes] of sessions) {
    sseRes.write(`event: webhook\ndata: ${JSON.stringify({ channel, payload })}\n\n`);
  }

  res.json({ received: true });
});

// Data sync endpoint (for AgentOS desktop app)
app.post('/sync', authMiddleware, (req, res) => {
  const { filename, data } = req.body;
  if (!filename || !data) {
    return res.status(400).json({ error: 'filename and data required' });
  }
  const filepath = join(DATA_DIR, `${filename}.json`);
  writeFileSync(filepath, JSON.stringify(data, null, 2), 'utf-8');
  res.json({ synced: true, filename, timestamp: new Date().toISOString() });
});

app.get('/sync/:filename', authMiddleware, (req, res) => {
  const filepath = join(DATA_DIR, `${req.params.filename}.json`);
  if (!existsSync(filepath)) {
    return res.status(404).json({ error: 'File not found' });
  }
  const data = JSON.parse(readFileSync(filepath, 'utf-8'));
  res.json({ filename: req.params.filename, data, timestamp: new Date().toISOString() });
});

// ============================================================
// Phase 1 API — Autonomous Agent Execution
// ============================================================

// Claude invoke (server-side)
app.post('/api/claude/invoke', authMiddleware, async (req, res) => {
  const { model, system, messages, maxTokens, injectBusinessContext } = req.body;
  try {
    const result = await callClaude({
      model, system, messages, maxTokens,
      injectBusinessContext: injectBusinessContext !== false,
      source: 'api',
    });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Agent runner
app.post('/api/agent/run', authMiddleware, async (req, res) => {
  const { agentId, taskId, prompt, options } = req.body;
  if (!agentId) return res.status(400).json({ error: 'agentId required' });
  try {
    const result = await runAgent(agentId, taskId, prompt, options);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Schedules CRUD
app.get('/api/schedules', authMiddleware, (req, res) => {
  res.json({ schedules: getSchedules(), log: getScheduleLog().slice(-50) });
});

app.post('/api/schedules', authMiddleware, (req, res) => {
  res.json(addSchedule(req.body));
});

app.put('/api/schedules/:id', authMiddleware, (req, res) => {
  res.json(updateSchedule(req.params.id, req.body));
});

app.delete('/api/schedules/:id', authMiddleware, (req, res) => {
  res.json(deleteSchedule(req.params.id));
});

app.post('/api/schedules/:id/run', authMiddleware, async (req, res) => {
  try {
    const result = await runScheduleNow(req.params.id);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Webhook routes config
app.get('/api/webhooks/routes', authMiddleware, (req, res) => {
  res.json(getWebhookRoutes());
});

app.put('/api/webhooks/routes', authMiddleware, (req, res) => {
  res.json(updateWebhookRoutes(req.body));
});

// Response queue (agent responses pending review)
app.get('/api/responses', authMiddleware, (req, res) => {
  res.json(getResponseQueue());
});

app.post('/api/responses/:id/approve', authMiddleware, (req, res) => {
  res.json(approveResponse(req.params.id));
});

// Sync meta (timestamps for all data files)
app.get('/sync/meta', authMiddleware, (req, res) => {
  try {
    const files = readdirSync(DATA_DIR).filter(f => f.endsWith('.json'));
    const meta = {};
    for (const f of files) {
      const stat = statSync(join(DATA_DIR, f));
      meta[f.replace('.json', '')] = {
        size: stat.size,
        modified: stat.mtime.toISOString(),
      };
    }
    res.json(meta);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================
// Phase 2 API — REST endpoints for Web Dashboard
// ============================================================

// Generic data CRUD (covers agents, tasks, crm, etc.)
const DATA_ENDPOINTS = [
  'agents', 'tasks', 'crm', 'audit', 'notifications',
  'whatsapp-messages', 'whatsapp-config', 'tool-connections',
];

for (const name of DATA_ENDPOINTS) {
  app.get(`/api/${name}`, authMiddleware, (req, res) => {
    const fp = join(DATA_DIR, `${name}.json`);
    if (!existsSync(fp)) return res.json([]);
    try { res.json(JSON.parse(readFileSync(fp, 'utf-8'))); }
    catch { res.json([]); }
  });

  app.put(`/api/${name}`, authMiddleware, (req, res) => {
    const fp = join(DATA_DIR, `${name}.json`);
    writeFileSync(fp, JSON.stringify(req.body, null, 2), 'utf-8');
    res.json({ success: true, filename: name });
  });
}

// Finance endpoints (multiple files)
for (const sub of ['invoices', 'quotes', 'expenses', 'finance-settings', 'api-usage']) {
  app.get(`/api/finance/${sub}`, authMiddleware, (req, res) => {
    const fp = join(DATA_DIR, `${sub}.json`);
    if (!existsSync(fp)) return res.json(sub === 'finance-settings' ? {} : []);
    try { res.json(JSON.parse(readFileSync(fp, 'utf-8'))); }
    catch { res.json([]); }
  });

  app.put(`/api/finance/${sub}`, authMiddleware, (req, res) => {
    const fp = join(DATA_DIR, `${sub}.json`);
    writeFileSync(fp, JSON.stringify(req.body, null, 2), 'utf-8');
    res.json({ success: true, filename: sub });
  });
}

// Agent memory & instincts
app.get('/api/memory/:agentId', authMiddleware, (req, res) => {
  const fp = join(DATA_DIR, `agent-memory-${req.params.agentId}.json`);
  if (!existsSync(fp)) return res.json([]);
  try { res.json(JSON.parse(readFileSync(fp, 'utf-8'))); }
  catch { res.json([]); }
});

app.get('/api/instincts/:agentId', authMiddleware, (req, res) => {
  const fp = join(DATA_DIR, `agent-instincts-${req.params.agentId}.json`);
  if (!existsSync(fp)) return res.json([]);
  try { res.json(JSON.parse(readFileSync(fp, 'utf-8'))); }
  catch { res.json([]); }
});

// Knowledge base
app.get('/api/knowledge', authMiddleware, (req, res) => {
  const fp = join(DATA_DIR, 'company-knowledge.json');
  if (!existsSync(fp)) return res.json({});
  try { res.json(JSON.parse(readFileSync(fp, 'utf-8'))); }
  catch { res.json({}); }
});

app.put('/api/knowledge', authMiddleware, (req, res) => {
  writeFileSync(join(DATA_DIR, 'company-knowledge.json'), JSON.stringify(req.body, null, 2), 'utf-8');
  res.json({ success: true });
});

// Prompt versions & interactions
app.get('/api/prompt/versions', authMiddleware, (req, res) => {
  const fp = join(DATA_DIR, 'prompt-versions.json');
  if (!existsSync(fp)) return res.json({});
  try { res.json(JSON.parse(readFileSync(fp, 'utf-8'))); }
  catch { res.json({}); }
});

app.get('/api/prompt/interactions', authMiddleware, (req, res) => {
  const fp = join(DATA_DIR, 'prompt-interactions.json');
  if (!existsSync(fp)) return res.json([]);
  try { res.json(JSON.parse(readFileSync(fp, 'utf-8'))); }
  catch { res.json([]); }
});

// SSE Events endpoint (for real-time updates in web dashboard)
app.get('/api/events', authMiddleware, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const clientId = randomUUID();
  sessions.set(`web_${clientId}`, res);

  res.write(`event: connected\ndata: ${JSON.stringify({ clientId })}\n\n`);

  req.on('close', () => {
    sessions.delete(`web_${clientId}`);
  });
});

// ============================================================
// Start Server
// ============================================================

// Initialize Phase 1 modules
initWebhookRoutes();

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 AgentOS MCP Server running on port ${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/health`);
  console.log(`   MCP:    http://localhost:${PORT}/mcp`);
  console.log(`   API:    http://localhost:${PORT}/api/*`);
  console.log(`   Data:   ${DATA_DIR}`);
  console.log(`   Tools:  ${TOOLS.length} MCP tools available\n`);

  // Start scheduler after server is up
  try {
    initScheduler();
  } catch (e) {
    console.error('[Scheduler] Init failed:', e.message);
  }
});
