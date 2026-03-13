/**
 * Scheduled Tasks for AgentOS MCP Server
 *
 * Uses node-cron to run agent tasks on a schedule.
 * Config stored in data/schedules.json.
 */

import cron from 'node-cron';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { runAgent, runTaskTemplate } from './agent-runner.js';

const DATA_DIR = process.env.DATA_DIR || '/opt/mcp-server/data';
const activeJobs = new Map();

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
 * Default schedules if none exist.
 */
const DEFAULT_SCHEDULES = [
  {
    id: 'daily-briefing',
    cron: '0 7 * * *',
    agentId: null, // Uses first CEO agent
    taskTemplate: 'daily-briefing',
    description: 'Taeglich um 7:00 — Erstellt einen Briefing-Bericht',
    enabled: false,
  },
  {
    id: 'kpi-check',
    cron: '0 9,17 * * 1-5',
    agentId: null,
    taskTemplate: 'kpi-check',
    description: 'Mo-Fr 9:00 + 17:00 — Prueft KPIs gegen Ziele',
    enabled: false,
  },
  {
    id: 'data-cleanup',
    cron: '0 3 * * 0',
    agentId: null,
    taskTemplate: 'cleanup',
    description: 'Sonntag 3:00 — Bereinigt alte Audit/Usage-Daten',
    enabled: false,
  },
];

/**
 * Find the CEO agent (or first available agent).
 */
function findDefaultAgent() {
  try {
    const agents = readJSON('agents.json');
    // Try CEO first
    const ceo = agents.find(a => a.hierarchy === 4 || a.department === 'Geschäftsführung');
    if (ceo) return ceo.id;
    // Fallback: first agent
    if (agents.length > 0) return agents[0].id;
    return null;
  } catch {
    return null;
  }
}

/**
 * Initialize scheduler — load schedules, start cron jobs.
 */
export function initScheduler() {
  console.log('[Scheduler] Initializing...');

  // Create default schedules if none exist
  let schedules = readJSON('schedules.json');
  if (!Array.isArray(schedules) || schedules.length === 0) {
    writeJSON('schedules.json', DEFAULT_SCHEDULES);
    schedules = DEFAULT_SCHEDULES;
    console.log('[Scheduler] Created default schedules (all disabled)');
  }

  // Register enabled jobs
  let started = 0;
  for (const schedule of schedules) {
    if (schedule.enabled && cron.validate(schedule.cron)) {
      startJob(schedule);
      started++;
    }
  }

  console.log(`[Scheduler] ${started}/${schedules.length} jobs active`);
}

/**
 * Start a single cron job.
 */
function startJob(schedule) {
  // Stop existing if any
  if (activeJobs.has(schedule.id)) {
    activeJobs.get(schedule.id).stop();
  }

  const job = cron.schedule(schedule.cron, async () => {
    console.log(`[Scheduler] Running: ${schedule.id} (${schedule.description || ''})`);

    const agentId = schedule.agentId || findDefaultAgent();
    if (!agentId) {
      console.error(`[Scheduler] No agent found for job ${schedule.id}`);
      logScheduleRun(schedule.id, false, 'Kein Agent gefunden');
      return;
    }

    try {
      let result;
      if (schedule.taskTemplate) {
        result = await runTaskTemplate(schedule.taskTemplate, agentId);
      } else if (schedule.taskId) {
        result = await runAgent(agentId, schedule.taskId);
      } else if (schedule.prompt) {
        result = await runAgent(agentId, null, schedule.prompt);
      } else {
        console.error(`[Scheduler] Job ${schedule.id} has no task/template/prompt`);
        return;
      }

      logScheduleRun(schedule.id, result.success, result.success ? 'OK' : result.error);
      console.log(`[Scheduler] ${schedule.id} ${result.success ? 'completed' : 'failed'}`);
    } catch (e) {
      logScheduleRun(schedule.id, false, e.message);
      console.error(`[Scheduler] ${schedule.id} error:`, e.message);
    }
  });

  activeJobs.set(schedule.id, job);
}

/**
 * Log a schedule run to data/schedule-log.json.
 */
function logScheduleRun(scheduleId, success, message) {
  try {
    const log = readJSON('schedule-log.json');
    log.push({
      scheduleId,
      success,
      message,
      ts: new Date().toISOString(),
    });
    if (log.length > 1000) log.splice(0, log.length - 1000);
    writeJSON('schedule-log.json', log);
  } catch {}
}

// ── API for managing schedules ───────────────────────────────

export function getSchedules() {
  return readJSON('schedules.json');
}

export function getScheduleLog() {
  return readJSON('schedule-log.json');
}

export function updateSchedule(id, updates) {
  const schedules = readJSON('schedules.json');
  const idx = schedules.findIndex(s => s.id === id);
  if (idx === -1) return { error: `Schedule "${id}" nicht gefunden` };

  Object.assign(schedules[idx], updates);
  writeJSON('schedules.json', schedules);

  // Restart or stop job
  if (schedules[idx].enabled && cron.validate(schedules[idx].cron)) {
    startJob(schedules[idx]);
  } else if (activeJobs.has(id)) {
    activeJobs.get(id).stop();
    activeJobs.delete(id);
  }

  return { success: true, schedule: schedules[idx] };
}

export function addSchedule(schedule) {
  const schedules = readJSON('schedules.json');
  if (schedules.find(s => s.id === schedule.id)) {
    return { error: `Schedule "${schedule.id}" existiert bereits` };
  }

  schedules.push(schedule);
  writeJSON('schedules.json', schedules);

  if (schedule.enabled && cron.validate(schedule.cron)) {
    startJob(schedule);
  }

  return { success: true, schedule };
}

export function deleteSchedule(id) {
  let schedules = readJSON('schedules.json');
  const idx = schedules.findIndex(s => s.id === id);
  if (idx === -1) return { error: `Schedule "${id}" nicht gefunden` };

  schedules.splice(idx, 1);
  writeJSON('schedules.json', schedules);

  if (activeJobs.has(id)) {
    activeJobs.get(id).stop();
    activeJobs.delete(id);
  }

  return { success: true };
}

export function runScheduleNow(id) {
  const schedules = readJSON('schedules.json');
  const schedule = schedules.find(s => s.id === id);
  if (!schedule) return Promise.resolve({ error: `Schedule "${id}" nicht gefunden` });

  const agentId = schedule.agentId || findDefaultAgent();
  if (!agentId) return Promise.resolve({ error: 'Kein Agent gefunden' });

  if (schedule.taskTemplate) {
    return runTaskTemplate(schedule.taskTemplate, agentId);
  } else if (schedule.prompt) {
    return runAgent(agentId, null, schedule.prompt);
  }
  return Promise.resolve({ error: 'Kein Task/Template/Prompt definiert' });
}

export default {
  initScheduler, getSchedules, getScheduleLog,
  updateSchedule, addSchedule, deleteSchedule, runScheduleNow,
};
