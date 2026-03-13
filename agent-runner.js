/**
 * Server-side Agent Runner for AgentOS
 *
 * Executes agent tasks autonomously on the server.
 * Loads agents from data/agents.json, runs them via Claude with server-side tools.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { callClaude, getBusinessContext } from './claude.js';
import { executeServerTool, getServerToolDefinitions } from './tools-server.js';

const DATA_DIR = process.env.DATA_DIR || '/opt/mcp-server/data';

function readJSON(filename) {
  const fp = join(DATA_DIR, filename);
  if (!existsSync(fp)) return [];
  try { return JSON.parse(readFileSync(fp, 'utf-8')); }
  catch { return []; }
}

function writeJSON(filename, data) {
  writeFileSync(join(DATA_DIR, filename), JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Run a specific agent with a task.
 *
 * @param {string} agentId - Agent ID from agents.json
 * @param {string} taskId - Task ID from tasks.json (optional — can provide taskPrompt instead)
 * @param {string} [taskPrompt] - Direct prompt (used by scheduler/webhooks)
 * @param {Object} [options]
 * @param {string} [options.model] - Override agent model
 * @param {number} [options.maxTokens] - Override max tokens
 * @param {boolean} [options.useTools] - Enable tool use (default: true)
 * @returns {Promise<{success, text, usage, toolResults, error?}>}
 */
export async function runAgent(agentId, taskId, taskPrompt, options = {}) {
  const startTime = Date.now();

  // Load agent
  const agents = readJSON('agents.json');
  const agent = agents.find(a => a.id === agentId);
  if (!agent) {
    return { success: false, error: `Agent "${agentId}" nicht gefunden.` };
  }

  // Load task (if taskId provided)
  let task = null;
  if (taskId) {
    const tasks = readJSON('tasks.json');
    task = tasks.find(t => t.id === taskId);
    if (!task) {
      return { success: false, error: `Task "${taskId}" nicht gefunden.` };
    }
  }

  // Build prompt
  const prompt = taskPrompt || (task
    ? `## Aufgabe: ${task.title}\n${task.description || ''}\n\nPrioritaet: ${task.priority || 'normal'}\nDeadline: ${task.deadline || 'keine'}`
    : 'Bitte berichte deinen aktuellen Status.');

  // Load instincts
  let instinctBlock = '';
  try {
    const instincts = readJSON(`agent-instincts-${agentId}.json`);
    const active = instincts.filter(i => (i.confidence || 0) >= 0.5);
    if (active.length > 0) {
      instinctBlock = '\n\n<AgentInstincts>\n' +
        active.map(i => `- ${i.rule} (Confidence: ${i.confidence})`).join('\n') +
        '\n</AgentInstincts>';
    }
  } catch {}

  // Load agent memory
  let memoryBlock = '';
  try {
    const memories = readJSON(`agent-memory-${agentId}.json`);
    if (memories.length > 0) {
      const recent = memories.slice(-10);
      memoryBlock = '\n\n<AgentMemory>\n' +
        recent.map(m => `- ${m.fact || m.text || JSON.stringify(m)}`).join('\n') +
        '\n</AgentMemory>';
    }
  } catch {}

  const systemPrompt = (agent.systemPrompt || `Du bist ${agent.name}, ein KI-Agent bei Businessplan-Ersteller.de.`)
    + instinctBlock
    + memoryBlock;

  const model = options.model || agent.model || 'claude-sonnet-4-6';
  const maxTokens = options.maxTokens || 4096;
  const useTools = options.useTools !== false;

  try {
    // Update task status
    if (task) {
      updateTaskStatus(taskId, 'working', agentId);
    }

    const result = await callClaude({
      model,
      system: systemPrompt,
      messages: [{ role: 'user', content: prompt }],
      maxTokens,
      tools: useTools ? getServerToolDefinitions() : undefined,
      executeTool: useTools ? executeServerTool : undefined,
      source: `agent:${agent.name}`,
    });

    // Update task status
    if (task) {
      updateTaskStatus(taskId, 'completed', agentId, result.text);
    }

    // Audit log
    appendAudit({
      type: 'agent_task_complete',
      agentId,
      agentName: agent.name,
      taskId: taskId || null,
      model,
      duration: Date.now() - startTime,
      tokens: result.usage,
      toolsUsed: (result.toolResults || []).map(t => t.toolName),
      source: 'server',
    });

    return {
      success: true,
      text: result.text,
      usage: result.usage,
      stopReason: result.stopReason,
      toolResults: result.toolResults,
    };

  } catch (e) {
    if (task) {
      updateTaskStatus(taskId, 'failed', agentId, e.message);
    }

    appendAudit({
      type: 'agent_task_failed',
      agentId,
      agentName: agent.name,
      taskId: taskId || null,
      error: e.message,
      duration: Date.now() - startTime,
      source: 'server',
    });

    return { success: false, error: e.message };
  }
}

/**
 * Run a task template (for scheduled jobs).
 */
export async function runTaskTemplate(templateName, agentId) {
  const templates = {
    'daily-briefing': `Erstelle einen kurzen Tages-Briefing-Bericht:
1. Lies die aktuellen Finanzdaten (invoices, expenses)
2. Lies die CRM-Pipeline
3. Fasse zusammen: Umsatz heute/Monat, offene Leads, anstehende Tasks
4. Schreibe das Ergebnis als JSON in die Datei "briefings" mit dem heutigen Datum als Key.`,

    'kpi-check': `Pruefe die aktuellen KPIs:
1. Lies finance-settings fuer die Ziele
2. Lies invoices fuer den IST-Stand
3. Berechne Abweichungen
4. Wenn die Abweichung > 20% ist, erstelle eine Warnung.
5. Schreibe das Ergebnis in die Datei "kpi-reports".`,

    'cleanup': `Fuehre ein Daten-Cleanup durch:
1. Lies die audit.json und entferne Eintraege aelter als 90 Tage
2. Lies die api-usage.json und entferne Eintraege aelter als 90 Tage
3. Schreibe die bereinigten Daten zurueck.`,
  };

  const prompt = templates[templateName];
  if (!prompt) {
    return { success: false, error: `Template "${templateName}" nicht gefunden.` };
  }

  return await runAgent(agentId, null, prompt);
}

// ── Helpers ──────────────────────────────────────────────────

function updateTaskStatus(taskId, status, agentId, output) {
  try {
    const tasks = readJSON('tasks.json');
    const idx = tasks.findIndex(t => t.id === taskId);
    if (idx === -1) return;

    tasks[idx].status = status;
    tasks[idx].assignedTo = agentId;
    tasks[idx].updatedAt = new Date().toISOString();
    if (output) tasks[idx].output = output;
    if (status === 'completed') tasks[idx].completedAt = new Date().toISOString();

    writeJSON('tasks.json', tasks);
  } catch (e) {
    console.error('[AgentRunner] Failed to update task:', e.message);
  }
}

function appendAudit(entry) {
  try {
    const audit = readJSON('audit.json');
    audit.push({
      id: `audit_${Date.now()}`,
      ...entry,
      ts: new Date().toISOString(),
    });
    if (audit.length > 2000) audit.splice(0, audit.length - 2000);
    writeJSON('audit.json', audit);
  } catch (e) {
    console.error('[AgentRunner] Failed to append audit:', e.message);
  }
}

export default { runAgent, runTaskTemplate };
