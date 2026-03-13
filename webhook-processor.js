/**
 * Webhook Processor for AgentOS MCP Server
 *
 * Routes incoming webhooks (WhatsApp, Email) to agents for autonomous processing.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { runAgent } from './agent-runner.js';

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

function readObject(filename) {
  const fp = join(DATA_DIR, filename);
  if (!existsSync(fp)) return {};
  try { return JSON.parse(readFileSync(fp, 'utf-8')); }
  catch { return {}; }
}

/**
 * Process a webhook event and optionally trigger an agent.
 */
export async function processWebhook(channel, payload) {
  const routes = readObject('webhook-routes.json');
  const channelConfig = routes[channel];

  if (!channelConfig || !channelConfig.enabled) {
    return { processed: false, reason: `Kein aktiver Webhook-Handler fuer "${channel}"` };
  }

  switch (channel) {
    case 'whatsapp':
      return await processWhatsApp(payload, channelConfig);
    case 'email':
      return await processEmail(payload, channelConfig);
    default:
      return await processGeneric(channel, payload, channelConfig);
  }
}

// ── WhatsApp Processing ──────────────────────────────────────

async function processWhatsApp(payload, config) {
  // Extract message from Meta webhook format
  const entry = payload?.entry?.[0];
  const changes = entry?.changes?.[0];
  const messages = changes?.value?.messages;

  if (!messages || messages.length === 0) {
    return { processed: false, reason: 'Keine Nachrichten im Webhook' };
  }

  const results = [];

  for (const msg of messages) {
    const senderPhone = msg.from;
    const text = msg.text?.body || msg.caption || '[Media]';

    // Store message
    storeWhatsAppMessage(senderPhone, text, 'incoming');

    // CRM lookup
    const contacts = readJSON('crm.json');
    let contact = contacts.find(c => c.phone === senderPhone || c.phone === `+${senderPhone}`);

    // Create new contact if not found
    if (!contact) {
      contact = {
        id: `c_${Date.now()}`,
        name: `WhatsApp ${senderPhone}`,
        phone: senderPhone,
        source: 'whatsapp',
        stage: 'eingang',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        notes: [],
      };
      contacts.push(contact);
      writeJSON('crm.json', contacts);
    }

    // Run agent if configured
    if (config.agentId) {
      const prompt = `Neue WhatsApp-Nachricht von ${contact.name} (${senderPhone}):\n\n"${text}"\n\n` +
        `CRM-Status: ${contact.stage}\n` +
        `Bitte antworte angemessen. ${config.autoReply ? 'Sende die Antwort direkt per WhatsApp.' : 'Erstelle einen Antwortvorschlag.'}`;

      const result = await runAgent(config.agentId, null, prompt);

      // Queue response for review (or auto-send)
      queueResponse({
        channel: 'whatsapp',
        to: senderPhone,
        contactId: contact.id,
        contactName: contact.name,
        incomingText: text,
        responseText: result.text,
        autoSent: config.autoReply && result.success,
        agentId: config.agentId,
        ts: new Date().toISOString(),
      });

      results.push({ phone: senderPhone, success: result.success, autoSent: config.autoReply });
    }
  }

  return { processed: true, results };
}

// ── Email Processing ─────────────────────────────────────────

async function processEmail(payload, config) {
  const { from, subject, body } = payload;

  if (!from || !subject) {
    return { processed: false, reason: 'E-Mail ohne Absender/Betreff' };
  }

  // CRM lookup by email
  const contacts = readJSON('crm.json');
  let contact = contacts.find(c => c.email === from);

  if (!contact) {
    contact = {
      id: `c_${Date.now()}`,
      name: from.split('@')[0],
      email: from,
      source: 'email',
      stage: 'eingang',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      notes: [],
    };
    contacts.push(contact);
    writeJSON('crm.json', contacts);
  }

  if (config.agentId) {
    const prompt = `Neue E-Mail von ${contact.name} (${from}):\n\n` +
      `Betreff: ${subject}\n\n${(body || '').substring(0, 2000)}\n\n` +
      `CRM-Status: ${contact.stage}\n` +
      `Bitte erstelle einen Antwortvorschlag.`;

    const result = await runAgent(config.agentId, null, prompt);

    queueResponse({
      channel: 'email',
      to: from,
      contactId: contact.id,
      contactName: contact.name,
      subject: `Re: ${subject}`,
      incomingText: body,
      responseText: result.text,
      autoSent: false, // Emails never auto-send
      agentId: config.agentId,
      ts: new Date().toISOString(),
    });

    return { processed: true, agentRan: result.success };
  }

  return { processed: true, agentRan: false, reason: 'Kein Agent konfiguriert' };
}

// ── Generic Processing ───────────────────────────────────────

async function processGeneric(channel, payload, config) {
  if (!config.agentId) {
    return { processed: false, reason: 'Kein Agent konfiguriert' };
  }

  const prompt = `Webhook "${channel}" empfangen:\n\n${JSON.stringify(payload, null, 2).substring(0, 3000)}\n\nBitte verarbeite dieses Event.`;
  const result = await runAgent(config.agentId, null, prompt);
  return { processed: true, success: result.success };
}

// ── Helpers ──────────────────────────────────────────────────

function storeWhatsAppMessage(phone, text, direction) {
  try {
    const messages = readJSON('whatsapp-messages.json');
    messages.push({
      id: `wa_${Date.now()}`,
      phone,
      text,
      direction,
      ts: new Date().toISOString(),
    });
    if (messages.length > 1000) messages.splice(0, messages.length - 1000);
    writeJSON('whatsapp-messages.json', messages);
  } catch {}
}

function queueResponse(response) {
  try {
    const queue = readJSON('response-queue.json');
    queue.push({ id: `rq_${Date.now()}`, ...response });
    if (queue.length > 500) queue.splice(0, queue.length - 500);
    writeJSON('response-queue.json', queue);
  } catch {}
}

// ── API ──────────────────────────────────────────────────────

export function getResponseQueue() {
  return readJSON('response-queue.json');
}

export function approveResponse(responseId) {
  const queue = readJSON('response-queue.json');
  const idx = queue.findIndex(r => r.id === responseId);
  if (idx === -1) return { error: 'Response nicht gefunden' };

  queue[idx].approved = true;
  queue[idx].approvedAt = new Date().toISOString();
  writeJSON('response-queue.json', queue);
  return { success: true, response: queue[idx] };
}

export function getWebhookRoutes() {
  return readObject('webhook-routes.json');
}

export function updateWebhookRoutes(routes) {
  writeJSON('webhook-routes.json', routes);
  return { success: true };
}

export function initWebhookRoutes() {
  const fp = join(DATA_DIR, 'webhook-routes.json');
  if (!existsSync(fp)) {
    const defaults = {
      whatsapp: { enabled: false, agentId: null, autoReply: false },
      email: { enabled: false, agentId: null, autoReply: false },
    };
    writeJSON('webhook-routes.json', defaults);
    console.log('[Webhook] Created default webhook routes (all disabled)');
  }
}

export default { processWebhook, getResponseQueue, approveResponse, getWebhookRoutes, updateWebhookRoutes, initWebhookRoutes };
