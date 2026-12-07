/**
 * Shared MCP response helpers and small shape helpers.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap anything thrown in a tool handler as an MCP error result: JSON
 * `{ code, retryable, message, details? }` from the shared plugin-SDK vocabulary.
 */
const fail = toolErrorResult;

/** "12.5 BRL", or null when there is no amount. */
function money(amount, currency) {
  const n = Number(amount);
  if (amount === null || amount === undefined || !Number.isFinite(n)) return null;
  return `${Math.round(n * 100) / 100} ${currency || ""}`.trim();
}

/** Drop null/undefined/empty-array keys so the agent reads only what is there. */
function compact(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

/**
 * A numeric Mercado Livre id from what someone typed ("#2000 0035 0841 9013",
 * "Venda 2000003508419013"), or null.
 */
function numericId(ref) {
  const raw = String(ref ?? "").trim();
  const digits = raw.replace(/^#/, "").replace(/[\s.\-]/g, "");
  if (/^\d{6,20}$/.test(digits)) return digits;
  const embedded = raw.match(/\d{10,20}/);
  return embedded ? embedded[0] : null;
}

/**
 * A listing id (MLB1234567890) from an id or a listing URL
 * (…/MLB-1234567890-produto-_JM, …/p/MLB123 is a catalog product, not a listing).
 */
function itemId(ref) {
  const raw = String(ref ?? "").trim();
  const match = raw.match(/\b(M[A-Z]{2})-?(\d{6,15})\b/i);
  if (!match) return null;
  return `${match[1].toUpperCase()}${match[2]}`;
}

/** Lower-case, trimmed, accent-free text for lenient matching. */
function fold(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
const WRITE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});

module.exports = { ok, fail, toolError, money, compact, numericId, itemId, fold, READ, WRITE };
