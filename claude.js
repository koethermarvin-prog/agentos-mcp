/**
 * Server-side Claude Integration for AgentOS MCP Server
 *
 * Wraps @anthropic-ai/sdk for autonomous agent execution on the server.
 * Includes: tool-use loop, spending guard, API usage logging, business context.
 */

import Anthropic from '@anthropic-ai/sdk';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';

const DATA_DIR = process.env.DATA_DIR || '/opt/mcp-server/data';

// Model pricing (USD per million tokens)
const MODEL_PRICING = {
  'claude-haiku-4-5-20251001': { input: 0.80, output: 4.00 },
  'claude-sonnet-4-6':        { input: 3.00, output: 15.00 },
  'claude-opus-4-6':          { input: 15.00, output: 75.00 },
};

// ── Helpers ──────────────────────────────────────────────────

function readJSON(filename) {
  const fp = join(DATA_DIR, filename);
  if (!existsSync(fp)) return filename.endsWith('.json') ? [] : {};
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

// ── Spending Guard ───────────────────────────────────────────

export function checkSpendingLimit() {
  try {
    const settings = readObject('finance-settings.json');
    const dailyLimit = settings.apiDailyLimitUSD ?? 50;
    const monthlyLimit = settings.apiMonthlyLimitUSD ?? 500;

    if (dailyLimit <= 0 && monthlyLimit <= 0) return null;

    const log = readJSON('api-usage.json');
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const monthStr = now.toISOString().slice(0, 7);

    let dailySpend = 0, monthlySpend = 0;
    for (const entry of log) {
      if (!entry.ts || !entry.costUSD) continue;
      if (entry.ts.startsWith(todayStr)) dailySpend += entry.costUSD;
      if (entry.ts.startsWith(monthStr)) monthlySpend += entry.costUSD;
    }

    if (dailyLimit > 0 && dailySpend >= dailyLimit) {
      return `Tageslimit erreicht ($${dailySpend.toFixed(2)}/$${dailyLimit.toFixed(2)})`;
    }
    if (monthlyLimit > 0 && monthlySpend >= monthlyLimit) {
      return `Monatslimit erreicht ($${monthlySpend.toFixed(2)}/$${monthlyLimit.toFixed(2)})`;
    }
    return null;
  } catch {
    return null;
  }
}

// ── API Usage Logging ────────────────────────────────────────

function logApiUsage({ model, usage, source }) {
  try {
    const pricing = MODEL_PRICING[model] || MODEL_PRICING['claude-sonnet-4-6'];
    const costUSD =
      ((usage.input_tokens || 0) * pricing.input +
       (usage.output_tokens || 0) * pricing.output) / 1_000_000;

    const log = readJSON('api-usage.json');
    log.push({
      ts: new Date().toISOString(),
      model,
      inputTokens: usage.input_tokens || 0,
      outputTokens: usage.output_tokens || 0,
      costUSD: Math.round(costUSD * 1_000_000) / 1_000_000,
      source: source || 'server',
    });

    // Keep last 5000 entries
    if (log.length > 5000) log.splice(0, log.length - 5000);
    writeJSON('api-usage.json', log);
  } catch (e) {
    console.error('[Claude] Failed to log API usage:', e.message);
  }
}

// ── Business Context ─────────────────────────────────────────

export function getBusinessContext() {
  const parts = [];

  try {
    const settings = readObject('finance-settings.json');
    const goals = settings?.goals;
    if (goals && goals.monthlyRevenue) {
      const invoices = readJSON('invoices.json');
      const now = new Date();
      const y = now.getFullYear(), m = now.getMonth() + 1;
      const MN = ['Jan','Feb','Mär','Apr','Mai','Jun','Jul','Aug','Sep','Okt','Nov','Dez'];

      let istRev = 0, avgsN = 0, bpkiN = 0;
      for (const inv of invoices) {
        if (inv.status !== 'paid' || !inv.paidDate) continue;
        const pd = new Date(inv.paidDate);
        if (pd.getFullYear() !== y || pd.getMonth() + 1 !== m) continue;
        const tot = (inv.items || []).reduce((s, it) => s + (it.quantity || 0) * (it.unitPrice || 0), 0);
        istRev += tot;
        if (inv.category === 'avgs') avgsN++;
        if (inv.category === 'businessplan') bpkiN++;
      }

      const gap = goals.monthlyRevenue - istRev;
      const pct = goals.monthlyRevenue > 0 ? Math.round((istRev / goals.monthlyRevenue) * 100) : 0;
      const fmt = (n) => new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(n);
      const prio = gap > 5000 ? 'HOHE PRIORITAET' : gap > 0 ? 'Umsatzluecke vorhanden' : 'Monatsziel erreicht!';

      parts.push(
        `## Unternehmensziele (${MN[m - 1]} ${y})\n` +
        `- Monatsziel: ${fmt(goals.monthlyRevenue)} | IST: ${fmt(istRev)} (${pct}%) | Luecke: ${fmt(gap)}\n` +
        `- AVGS-Kunden: ${avgsN}/${goals.avgsKunden || 0} | BusinessplanKI: ${bpkiN}/${goals.businessplanKI || 0}\n` +
        `- Status: ${prio}`
      );
    }
  } catch {}

  parts.push(
    '## Kommunikations-Leitlinien\n' +
    '- Social Proof: 100% Erfolgsquote, echte Bewertungen\n' +
    '- Reciprocity: Kostenlose Erstberatung + Vorlage\n' +
    '- Commitment: Kleine Schritte (Erstgespraech -> Unterlagen -> Coaching)\n' +
    '- Authority: AVGS-Zertifizierung, echte Erfahrung\n' +
    '- ANTI-MUSTER: Kein kuenstlicher Druck, keine Manipulation'
  );

  parts.push(
    '## Aktuelle Prioritaeten\n' +
    '1. Website-Relaunch: Conversion-Strecke schaerfen\n' +
    '2. AVGS-Lead-Generierung: Vorqualifiziert ansprechen\n' +
    '3. Bewertungsaufbau: Google, TrustPilot, ProvenExpert'
  );

  return parts.length > 0 ? `\n\n${parts.join('\n\n')}` : '';
}

// ── Main Claude Call ─────────────────────────────────────────

/**
 * Call Claude with optional tool-use loop.
 *
 * @param {Object} params
 * @param {string} params.model - Model ID (default: claude-sonnet-4-6)
 * @param {string} params.system - System prompt
 * @param {Array} params.messages - Message array [{role, content}]
 * @param {number} params.maxTokens - Max output tokens (default: 4096)
 * @param {Array} [params.tools] - Tool definitions for tool-use mode
 * @param {Function} [params.executeTool] - Tool executor fn(name, input) => result
 * @param {Function} [params.onChunk] - Streaming callback for text chunks
 * @param {Function} [params.onToolUse] - Callback for tool execution events
 * @param {boolean} [params.injectBusinessContext] - Inject business context (default: true)
 * @param {string} [params.source] - Source label for API usage log
 * @returns {Promise<{text, usage, stopReason, toolResults?}>}
 */
export async function callClaude({
  model = 'claude-sonnet-4-6',
  system,
  messages,
  maxTokens = 4096,
  tools,
  executeTool,
  onChunk,
  onToolUse,
  injectBusinessContext = true,
  source = 'server',
}) {
  // Spending guard
  const spendingError = checkSpendingLimit();
  if (spendingError) {
    throw new Error(`💰 ${spendingError}`);
  }

  // API keys
  const primaryKey = process.env.ANTHROPIC_API_KEY;
  const backupKey = process.env.ANTHROPIC_API_KEY_BACKUP;

  if (!primaryKey) {
    throw new Error('ANTHROPIC_API_KEY nicht gesetzt in .env');
  }

  const keys = [{ key: primaryKey, label: 'Primär' }];
  if (backupKey) keys.push({ key: backupKey, label: 'Backup' });

  // Inject business context
  const fullSystem = injectBusinessContext
    ? (system || 'Du bist ein hilfreicher KI-Agent.') + getBusinessContext()
    : (system || 'Du bist ein hilfreicher KI-Agent.');

  const hasTools = Array.isArray(tools) && tools.length > 0;

  for (let attempt = 0; attempt < keys.length; attempt++) {
    const { key, label } = keys[attempt];

    try {
      const client = new Anthropic({ apiKey: key });

      // ── Tool-use mode (non-streaming loop) ──
      if (hasTools && executeTool) {
        let currentMessages = [...messages];
        let fullText = '';
        const allToolResults = [];

        while (true) {
          const response = await client.messages.create({
            model,
            max_tokens: maxTokens,
            system: fullSystem,
            messages: currentMessages,
            tools,
          });

          // Collect text
          for (const block of response.content) {
            if (block.type === 'text' && block.text) {
              fullText += block.text;
              if (onChunk) onChunk(block.text);
            }
          }

          if (response.stop_reason === 'tool_use') {
            const toolUseBlocks = response.content.filter(b => b.type === 'tool_use');
            const toolResults = [];

            for (const toolUse of toolUseBlocks) {
              if (onToolUse) onToolUse({ toolName: toolUse.name, input: toolUse.input, phase: 'start' });

              let result;
              try {
                result = await executeTool(toolUse.name, toolUse.input);
              } catch (e) {
                result = { error: e.message };
              }

              if (onToolUse) onToolUse({ toolName: toolUse.name, result, phase: 'done' });

              allToolResults.push({ toolName: toolUse.name, input: toolUse.input, result });
              toolResults.push({
                type: 'tool_result',
                tool_use_id: toolUse.id,
                content: JSON.stringify(result),
              });
            }

            currentMessages = [
              ...currentMessages,
              { role: 'assistant', content: response.content },
              { role: 'user', content: toolResults },
            ];
          } else {
            // end_turn
            logApiUsage({ model, usage: response.usage, source });
            return {
              text: fullText,
              usage: response.usage,
              stopReason: response.stop_reason,
              toolResults: allToolResults,
            };
          }
        }

      // ── Simple mode (no tools) ──
      } else {
        const response = await client.messages.create({
          model,
          max_tokens: maxTokens,
          system: fullSystem,
          messages,
        });

        const text = response.content
          .filter(b => b.type === 'text')
          .map(b => b.text)
          .join('');

        logApiUsage({ model, usage: response.usage, source });

        return {
          text,
          usage: response.usage,
          stopReason: response.stop_reason,
        };
      }

    } catch (e) {
      const isRetryable = e.status === 429 || e.status === 529 ||
        e.message?.includes('rate_limit') || e.message?.includes('overloaded');

      if (isRetryable && attempt < keys.length - 1) {
        console.warn(`[Claude] Key ${label} rate-limitiert, switching to backup...`);
        continue;
      }
      throw e;
    }
  }
}

export default { callClaude, checkSpendingLimit, getBusinessContext };
