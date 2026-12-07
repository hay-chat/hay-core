/**
 * Turn what the agent passes ("Status": "done", "Order date": "2026-12-07")
 * into monday.com column values, checked against the board's columns first.
 *
 * Formats (https://developer.monday.com/api-reference/reference/column-types-reference):
 *   text "…" · long_text {text} · numbers "12.5" · email {email,text}
 *   phone {phone,countryShortName} (https://developer.monday.com/api-reference/reference/phone)
 *   link {url,text} · date {date[,time]} · checkbox {checked:"true"} or null
 *   status {index:<label id>} (https://developer.monday.com/api-reference/reference/status:
 *     "index" takes the label's stable `id` from the column settings)
 *   dropdown {labels:[…]} (https://developer.monday.com/api-reference/reference/dropdown)
 * Labels are never created (no `create_labels_if_missing`): an unknown status or
 * dropdown label is refused with the board's own labels, so the agent never
 * invents a new one.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { matchByName } = require("./format");
const { pickColumn } = require("./boards");

/** Dialling code → ISO-2, for phone numbers given without a country. Longest prefix wins. */
const DIAL_CODES = {
  1: "US",
  7: "RU",
  27: "ZA",
  30: "GR",
  31: "NL",
  32: "BE",
  33: "FR",
  34: "ES",
  39: "IT",
  41: "CH",
  43: "AT",
  44: "GB",
  45: "DK",
  46: "SE",
  47: "NO",
  48: "PL",
  49: "DE",
  51: "PE",
  52: "MX",
  54: "AR",
  55: "BR",
  56: "CL",
  57: "CO",
  58: "VE",
  61: "AU",
  64: "NZ",
  81: "JP",
  82: "KR",
  86: "CN",
  90: "TR",
  91: "IN",
  351: "PT",
  353: "IE",
  598: "UY",
  595: "PY",
  593: "EC",
  591: "BO",
  972: "IL",
  971: "AE",
};

/** The active labels of a status or dropdown column: `[{ id, label }]`. */
function columnLabels(column) {
  const labels = (column.settings && column.settings.labels) || [];
  if (Array.isArray(labels)) {
    return labels
      .filter((l) => l && !l.is_deactivated && String(l.label ?? l.name ?? "").trim())
      .map((l) => ({ id: l.id, label: String(l.label ?? l.name) }));
  }
  // Older map shape { "<id>": "<label>" }.
  return Object.entries(labels)
    .filter(([, label]) => String(label || "").trim())
    .map(([id, label]) => ({ id: Number(id), label: String(label) }));
}

/** The status label the agent means, or BAD_INPUT listing the board's labels. */
function pickLabel(column, value) {
  const labels = columnLabels(column);
  const { match, candidates } = matchByName(labels, value, (l) => l.label, (l) => `#${l.id}`);
  if (match) return match;
  const list = (candidates.length ? candidates : labels).map((l) => `"${l.label}"`).join(", ");
  throw toolError(
    "BAD_INPUT",
    candidates.length
      ? `Several ${column.title} labels match "${value}": ${list}. Which one?`
      : `"${value}" is not a ${column.title} label. Use one of: ${list}.`,
    { details: { column: column.title, labels: labels.map((l) => l.label) } },
  );
}

function parsePhone(column, raw) {
  const text = String(raw).trim();
  const withCountry = text.match(/^(.*\d)\s+([A-Za-z]{2})$/);
  const number = (withCountry ? withCountry[1] : text).replace(/[^\d+]/g, "");
  const digits = number.replace(/\D/g, "");
  if (digits.length < 6) {
    throw toolError("BAD_INPUT", `"${text}" is not a phone number for ${column.title}.`);
  }
  let country = withCountry ? withCountry[2].toUpperCase() : null;
  if (!country && number.startsWith("+")) {
    for (const len of [3, 2, 1]) {
      const hit = DIAL_CODES[digits.slice(0, len)];
      if (hit) {
        country = hit;
        break;
      }
    }
  }
  if (!country) {
    throw toolError(
      "BAD_INPUT",
      `Give ${column.title} with its country code, e.g. "+5511987654321" or "11987654321 BR".`,
    );
  }
  return { phone: number.startsWith("+") ? number : digits, countryShortName: country };
}

function parseDate(column, raw) {
  const text = String(raw).trim();
  const m = text.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) {
    throw toolError("BAD_INPUT", `Give ${column.title} as YYYY-MM-DD (optionally with HH:MM), not "${text}".`);
  }
  return m[2] ? { date: m[1], time: `${m[2]}:${m[3]}:${m[4] || "00"}` } : { date: m[1] };
}

const truthy = (v) => v === true || /^(true|yes|sim|1|checked|on|x)$/i.test(String(v).trim());

/** One column value in monday's format. `null` clears the column. */
function encodeValue(column, value) {
  if (value === null) return null;
  const text = Array.isArray(value) ? value.join(", ") : String(value).trim();
  switch (column.type) {
    case "text":
      return text;
    case "long_text":
      return { text };
    case "numbers": {
      const n = Number(text.replace(/\s/g, "").replace(",", "."));
      if (!Number.isFinite(n)) throw toolError("BAD_INPUT", `${column.title} takes a number, not "${text}".`);
      return String(n);
    }
    case "status":
      return { index: pickLabel(column, text).id };
    case "dropdown": {
      const wanted = (Array.isArray(value) ? value.map(String) : text.split(",")).map((s) => s.trim()).filter(Boolean);
      const labels = columnLabels(column);
      if (!labels.length) return { labels: wanted };
      return { labels: wanted.map((w) => pickLabel(column, w).label) };
    }
    case "date":
      return parseDate(column, text);
    case "email":
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) {
        throw toolError("BAD_INPUT", `${column.title} takes an email address, not "${text}".`);
      }
      return { email: text, text };
    case "phone":
      return parsePhone(column, text);
    case "link":
      if (!/^https?:\/\//i.test(text)) {
        throw toolError("BAD_INPUT", `${column.title} takes a web address starting with https://.`);
      }
      return { url: text, text };
    case "checkbox":
      return truthy(value) ? { checked: "true" } : null;
    default:
      throw toolError(
        "BAD_INPUT",
        `${column.title} is a ${column.type} column, which the assistant cannot set. Columns it can ` +
          "set are text, long text, numbers, status, dropdown, date, email, phone, link and checkbox.",
      );
  }
}

/**
 * Column title (or id) → value, as monday's `column_values` object keyed by
 * column id. Returns `{ values, titles }`. Refuses the item name column (use
 * `item_name`) and columns of other types.
 */
function buildColumnValues(board, input, { allowClear }) {
  const values = {};
  const titles = [];
  for (const [key, value] of Object.entries(input || {})) {
    if (value === undefined) continue;
    const column = pickColumn(board, key);
    if (column.id === "name") {
      throw toolError("BAD_INPUT", "Set the item's name with item_name, not in column_values.");
    }
    if (value === null && !allowClear) continue;
    values[column.id] = encodeValue(column, value);
    titles.push(column.title);
  }
  return { values, titles };
}

module.exports = { buildColumnValues, encodeValue, pickLabel, columnLabels };
