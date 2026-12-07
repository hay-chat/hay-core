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

/**
 * Magalu amounts are integers with a `normalizer` (100 for cents):
 * `{ total: 12990, normalizer: 100, currency: "BRL" }` is "129.9 BRL".
 * Returns null when there is no amount.
 */
function money(amount, normalizer, currency) {
  const n = Number(amount);
  if (amount === null || amount === undefined || !Number.isFinite(n)) return null;
  const divisor = Number(normalizer) > 0 ? Number(normalizer) : 100;
  return `${Math.round((n / divisor) * 100) / 100} ${currency || "BRL"}`.trim();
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

/** Lower-case, trimmed, accent-free text for lenient matching. */
function fold(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

/** "2026-11-03" or an ISO date/time → ISO 8601 with an offset, for Magalu's date filters. */
function dateFilter(value, endOfDay) {
  if (!value) return undefined;
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T${endOfDay ? "23:59:59" : "00:00:00"}-03:00`;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw toolError("BAD_INPUT", `"${value}" is not a date. Use YYYY-MM-DD, e.g. 2026-11-03.`);
  }
  return parsed.toISOString();
}

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
const WRITE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});

module.exports = { ok, fail, toolError, money, compact, fold, dateFilter, READ, WRITE };
