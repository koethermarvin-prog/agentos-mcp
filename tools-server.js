/**
 * Server-side Tool Execution for AgentOS
 *
 * Subset of tools that can run without Electron desktop.
 * Desktop-only tools (Canva, dialogs, rclone) return errors.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';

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

// ── Server-capable tools ─────────────────────────────────────

const serverTools = {
  // Web search via fetch
  async web_search({ query }) {
    try {
      const res = await fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1`);
      const data = await res.json();
      const results = (data.RelatedTopics || []).slice(0, 5).map(t => ({
        text: t.Text || '',
        url: t.FirstURL || '',
      }));
      return { query, results, abstract: data.Abstract || '' };
    } catch (e) {
      return { error: e.message };
    }
  },

  // Web fetch
  async web_fetch({ url, method, headers, body }) {
    try {
      const opts = { method: method || 'GET', headers: headers || {} };
      if (body) opts.body = body;
      const res = await fetch(url, opts);
      const ct = res.headers.get('content-type') || '';
      let data;
      if (ct.includes('json')) {
        data = await res.json();
      } else {
        data = await res.text();
        if (data.length > 10000) data = data.substring(0, 10000) + '\n...(truncated)';
      }
      return { status: res.status, contentType: ct, data };
    } catch (e) {
      return { error: e.message };
    }
  },

  // Email send via nodemailer (lazy import)
  async send_email({ to, subject, body, html }) {
    try {
      const config = readJSON('email-config.json');
      if (!config.host || !config.user) {
        return { error: 'E-Mail nicht konfiguriert auf dem Server. Bitte email-config.json anlegen.' };
      }
      const nodemailer = (await import('nodemailer')).default;
      const transporter = nodemailer.createTransport({
        host: config.host,
        port: config.port || 587,
        secure: config.secure ?? false,
        auth: { user: config.user, pass: config.pass },
      });
      const info = await transporter.sendMail({
        from: config.from || config.user,
        to,
        subject,
        text: body,
        html: html || undefined,
      });
      return { success: true, messageId: info.messageId };
    } catch (e) {
      return { error: e.message };
    }
  },

  // WhatsApp send via Meta Graph API
  async whatsapp_send({ to, text }) {
    try {
      const config = readJSON('whatsapp-config.json');
      if (!config.accessToken || !config.phoneNumberId) {
        return { error: 'WhatsApp nicht konfiguriert. Bitte whatsapp-config.json pruefen.' };
      }
      const res = await fetch(
        `https://graph.facebook.com/v18.0/${config.phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${config.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to,
            type: 'text',
            text: { body: text },
          }),
        }
      );
      const data = await res.json();
      return data.messages ? { success: true, messageId: data.messages[0]?.id } : { error: JSON.stringify(data) };
    } catch (e) {
      return { error: e.message };
    }
  },

  // CRM read
  async crm_read() {
    return readJSON('crm.json');
  },

  // CRM update contact
  async crm_update({ contactId, updates }) {
    const contacts = readJSON('crm.json');
    const idx = contacts.findIndex(c => c.id === contactId);
    if (idx === -1) return { error: `Contact ${contactId} not found` };
    Object.assign(contacts[idx], updates, { updatedAt: new Date().toISOString() });
    writeJSON('crm.json', contacts);
    return { success: true, contact: contacts[idx] };
  },

  // CRM add contact
  async crm_add({ name, email, phone, source, stage }) {
    const contacts = readJSON('crm.json');
    const contact = {
      id: `c_${Date.now()}`,
      name,
      email: email || '',
      phone: phone || '',
      source: source || 'webhook',
      stage: stage || 'eingang',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      notes: [],
    };
    contacts.push(contact);
    writeJSON('crm.json', contacts);
    return { success: true, contact };
  },

  // Read data file
  async data_read({ filename }) {
    return readJSON(`${filename}.json`);
  },

  // Write data file
  async data_write({ filename, data }) {
    writeJSON(`${filename}.json`, data);
    return { success: true, filename };
  },

  // Get current date/time
  async get_datetime() {
    const now = new Date();
    return {
      iso: now.toISOString(),
      date: now.toLocaleDateString('de-DE'),
      time: now.toLocaleTimeString('de-DE'),
      weekday: now.toLocaleDateString('de-DE', { weekday: 'long' }),
    };
  },
};

// Desktop-only tools that can't run on server
const DESKTOP_ONLY = new Set([
  'canva_create', 'canva_edit', 'image_generate',
  'pdf_read', 'docx_read', 'docx_write', 'pptx_write', 'xlsx_write',
  'file_dialog', 'rclone_sync', 'scrapling_scrape',
]);

/**
 * Execute a tool on the server.
 * Returns result object or error.
 */
export async function executeServerTool(name, input) {
  if (DESKTOP_ONLY.has(name)) {
    return { error: `Tool "${name}" ist nur auf dem Desktop verfuegbar, nicht auf dem Server.` };
  }

  const handler = serverTools[name];
  if (!handler) {
    return { error: `Unbekanntes Server-Tool: ${name}` };
  }

  return await handler(input || {});
}

/**
 * Get tool definitions for Claude (JSON Schema format).
 */
export function getServerToolDefinitions() {
  return [
    {
      name: 'web_search',
      description: 'Suche im Internet nach Informationen',
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Suchbegriff' } },
        required: ['query'],
      },
    },
    {
      name: 'web_fetch',
      description: 'Lade eine Webseite oder API-Antwort',
      input_schema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          method: { type: 'string', enum: ['GET', 'POST'], default: 'GET' },
          headers: { type: 'object' },
          body: { type: 'string' },
        },
        required: ['url'],
      },
    },
    {
      name: 'send_email',
      description: 'Sende eine E-Mail',
      input_schema: {
        type: 'object',
        properties: {
          to: { type: 'string' },
          subject: { type: 'string' },
          body: { type: 'string' },
          html: { type: 'string' },
        },
        required: ['to', 'subject', 'body'],
      },
    },
    {
      name: 'whatsapp_send',
      description: 'Sende eine WhatsApp-Nachricht',
      input_schema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Telefonnummer mit Laendervorwahl' },
          text: { type: 'string' },
        },
        required: ['to', 'text'],
      },
    },
    {
      name: 'crm_read',
      description: 'Lese alle CRM-Kontakte',
      input_schema: { type: 'object', properties: {} },
    },
    {
      name: 'crm_update',
      description: 'Aktualisiere einen CRM-Kontakt',
      input_schema: {
        type: 'object',
        properties: {
          contactId: { type: 'string' },
          updates: { type: 'object', description: 'Felder zum Aktualisieren' },
        },
        required: ['contactId', 'updates'],
      },
    },
    {
      name: 'crm_add',
      description: 'Erstelle einen neuen CRM-Kontakt',
      input_schema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          email: { type: 'string' },
          phone: { type: 'string' },
          source: { type: 'string' },
          stage: { type: 'string', enum: ['eingang', 'screening', 'analyse', 'coaching_aktiv', 'avgs_bereit', 'abgeschlossen'] },
        },
        required: ['name'],
      },
    },
    {
      name: 'data_read',
      description: 'Lese eine Datendatei vom Server',
      input_schema: {
        type: 'object',
        properties: { filename: { type: 'string' } },
        required: ['filename'],
      },
    },
    {
      name: 'data_write',
      description: 'Schreibe Daten in eine Datei',
      input_schema: {
        type: 'object',
        properties: {
          filename: { type: 'string' },
          data: { description: 'Die zu speichernden Daten' },
        },
        required: ['filename', 'data'],
      },
    },
    {
      name: 'get_datetime',
      description: 'Aktuelle Uhrzeit und Datum abrufen',
      input_schema: { type: 'object', properties: {} },
    },
  ];
}

export default { executeServerTool, getServerToolDefinitions };
