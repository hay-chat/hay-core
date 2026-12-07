/**
 * Shared MCP response helpers plus BigCommerce-shape helpers.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap anything thrown in a tool handler as an MCP error result: JSON
 * `{ code, retryable, message, details? }` from the shared plugin-SDK vocabulary.
 * Uncoded errors become INTERNAL, so every expected failure must throw a ToolError.
 */
const fail = toolErrorResult;

/** BigCommerce money fields are floats or float strings; 0 when absent. */
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Round to cents. */
const round2 = (n) => Math.round(num(n) * 100) / 100;

/** A plain amount with two decimals and its currency code. */
function money(value, currency) {
  return { amount: num(value).toFixed(2), currency: currency || null };
}

/** V2 dates are RFC-2822 ("Tue, 20 Nov 2012 00:00:00 +0000"), V3 ISO-8601 → ISO UTC (or the raw value). */
function when(value) {
  if (!value || typeof value !== "string") return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? value : new Date(t).toISOString();
}

const clean = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * MCP tool annotations. Core caches them from tools/list and the dashboard
 * classifies read / write / destructive from them; tool-risk.js overrides the
 * write categories.
 */
const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
const WRITE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});
const DESTRUCTIVE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
});

module.exports = { toolError, ok, fail, num, round2, money, when, clean, READ, WRITE, DESTRUCTIVE };
