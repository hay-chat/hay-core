/**
 * Normalising what customers type: emails, tags, custom fields, money, and
 * names matched against Drip campaigns and workflows.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

/** Trimmed, lower-cased email, or null when it is not an email. */
function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+$/.test(email) ? email : null;
}

/** The email a tool acts on; BAD_INPUT when missing or not an email. */
function requireEmail(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    throw toolError(
      "BAD_INPUT",
      "Give the customer's email address: Drip finds subscribers by email.",
    );
  }
  const email = normalizeEmail(value);
  if (!email)
    throw toolError("BAD_INPUT", `"${value}" is not a valid email. Ask the customer to check it.`);
  return email;
}

/** Lower-case, accent-free, single-spaced text for lenient matching. */
function fold(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();
}

/** Tags from an array or a comma-separated string: trimmed, no empties, no duplicates. */
function parseTags(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = String(item ?? "").trim();
    if (!tag || seen.has(fold(tag))) continue;
    seen.add(fold(tag));
    out.push(tag);
  }
  return out;
}

/** Cents (Drip's lifetime_value) as a decimal amount, e.g. 10000 → 100. */
function centsToAmount(cents) {
  const n = Number(cents);
  return Number.isFinite(n) ? Math.round(n) / 100 : undefined;
}

/**
 * Pick the one record whose name matches `wanted`: an id, an exact (folded)
 * name, then a unique partial match. Throws BAD_INPUT listing the options
 * otherwise, so the agent can ask.
 */
function matchByName(records, wanted, { what }) {
  const target = fold(wanted);
  const byId = records.filter((r) => String(r.id) === String(wanted).trim());
  if (byId.length === 1) return byId[0];
  const exact = records.filter((r) => fold(r.name) === target);
  if (exact.length === 1) return exact[0];
  const partial = exact.length
    ? exact
    : records.filter((r) => target && fold(r.name).includes(target));
  if (partial.length === 1) return partial[0];
  const options = records.map((r) => r.name).slice(0, 20);
  throw toolError(
    "BAD_INPUT",
    partial.length
      ? `More than one ${what} matches "${wanted}": ${partial.map((r) => r.name).join(", ")}. Ask which one.`
      : `No ${what} is called "${wanted}". Options: ${options.join(", ") || "none"}.`,
    { details: { options } },
  );
}

module.exports = { normalizeEmail, requireEmail, fold, parseTags, centsToAmount, matchByName };
