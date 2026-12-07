/**
 * Shared helpers for the ActiveCampaign tools: MCP responses, lenient text
 * matching, email and money normalisation.
 *
 * The tools take what a customer says ("newsletter", "VIP", "R$ 1.200") and
 * normalise it here, so the agent never has to translate a request into
 * ActiveCampaign ids and cents itself.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so every throw becomes a coded MCP error result (JSON
 * `{ code, retryable, message, details? }`). The MCP `extra` (with core's
 * `_meta`, see lib/identity.js) is passed through.
 */
const handle = (fn) => async (args, extra) => {
  try {
    return ok(await fn(args, extra));
  } catch (err) {
    return toolErrorResult(err);
  }
};

// ─────────────────────────────── text ───────────────────────────────

/** Lowercase, strip accents and punctuation, collapse whitespace. */
function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9@.]+/g, " ")
    .trim();
}

/**
 * Find one item by id or by name, leniently. Returns `{ match, candidates }`:
 * `match` when exactly one item fits (exact id, exact name, or the only
 * partial match), otherwise the partial matches so the caller can ask.
 */
function matchByName(items, query, nameOf) {
  const q = norm(query);
  if (!q) return { match: null, candidates: [] };
  const byId = items.find((it) => String(it.id) === String(query).trim());
  if (byId) return { match: byId, candidates: [byId] };
  const exact = items.filter((it) => norm(nameOf(it)) === q);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  const tokens = q.split(" ");
  const partial = items.filter((it) => {
    const name = norm(nameOf(it));
    return tokens.every((t) => name.includes(t));
  });
  if (exact.length === 0 && partial.length === 1) return { match: partial[0], candidates: partial };
  return { match: null, candidates: exact.length ? exact : partial };
}

/** Lenient email: trims, lowercases, rejects only what cannot be an address. */
function cleanEmail(value, field = "email") {
  const email = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw toolError(
      "BAD_INPUT",
      `"${value ?? ""}" is not an email address. Ask the customer for the email they receive ` +
        "your emails at.",
      { details: { field } },
    );
  }
  return email;
}

/** A non-empty trimmed string, or undefined. */
function text(value) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s ? s : undefined;
}

// ─────────────────────────────── money ──────────────────────────────

/**
 * A money amount as a customer writes it ("1.200,50", "1,200.50", "R$ 300",
 * 300) in major units. Returns a non-negative number or throws BAD_INPUT.
 */
function parseAmount(value, field = "value") {
  if (typeof value === "number") {
    if (Number.isFinite(value) && value >= 0) return value;
  } else {
    let s = String(value ?? "").replace(/[^\d.,-]/g, "");
    const lastComma = s.lastIndexOf(",");
    const lastDot = s.lastIndexOf(".");
    if (lastComma > lastDot) {
      // "1.200,50" or "300,5": comma is the decimal separator.
      s = s.replace(/\./g, "").replace(",", ".");
    } else {
      s = s.replace(/,/g, "");
    }
    const n = Number(s);
    if (s && Number.isFinite(n) && n >= 0) return n;
  }
  throw toolError(
    "BAD_INPUT",
    `"${value}" is not an amount. Give the deal value as a number, e.g. 1200.50.`,
    {
      details: { field },
    },
  );
}

/** ActiveCampaign stores deal values in cents as strings ("494227" = 4,942.27). */
function formatCents(cents, currency) {
  const amount = Number(cents) / 100;
  const code = String(currency || "usd").toUpperCase();
  if (!Number.isFinite(amount)) return null;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${code}`;
  }
}

module.exports = { ok, handle, norm, matchByName, cleanEmail, text, parseAmount, formatCents };
