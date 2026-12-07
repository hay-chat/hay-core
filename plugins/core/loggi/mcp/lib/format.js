/**
 * Shared helpers for the Loggi tools: MCP responses, CEP validation, Brazilian
 * number parsing, money.
 */

const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }] };
}

/**
 * Wrap a handler so its return value becomes an MCP result and every throw a
 * coded error result `{ code, retryable, message, details? }`.
 */
const handle = (fn) => async (args, extra) => {
  try {
    return ok(await fn(args, extra));
  } catch (err) {
    return toolErrorResult(err);
  }
};

/** Drop null, undefined and empty-string fields so the agent reads only what is known. */
function compact(object) {
  const out = {};
  for (const [key, value] of Object.entries(object)) {
    if (value === null || value === undefined || value === "") continue;
    out[key] = value;
  }
  return out;
}

/** A trimmed non-empty string, or null. */
function clean(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * A CEP as 8 digits. Accepts "01310-100", "01.310-100", " 01310100 ".
 * Refuses anything else with BAD_INPUT naming the field.
 */
function normalizeCep(input, field = "cep") {
  const raw = String(input ?? "").trim();
  const digits = raw.replace(/[\s.\-]/g, "");
  if (!/^\d{8}$/.test(digits) || /^0{8}$/.test(digits)) {
    throw toolError(
      "BAD_INPUT",
      `"${raw.slice(0, 20)}" is not a valid CEP. A CEP has 8 digits, e.g. 01310-100. Ask the ` +
        "customer to check it.",
      { details: { field } },
    );
  }
  return digits;
}

const cepText = (cep) => `${cep.slice(0, 5)}-${cep.slice(5)}`;

/**
 * A number from what a person wrote: 129.9, "129,90", "R$ 1.299,90",
 * "1,299.90". Returns null when there is no number.
 */
function parseNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  let text = value.replace(/[^\d.,\-]/g, "");
  if (!/\d/.test(text)) return null;
  const lastComma = text.lastIndexOf(",");
  const lastDot = text.lastIndexOf(".");
  if (lastComma > lastDot) {
    text = text.replace(/\./g, "").replace(",", ".");
  } else if (lastDot > lastComma && lastComma !== -1) {
    text = text.replace(/,/g, "");
  } else if (lastComma === -1 && (text.match(/\./g) || []).length > 1) {
    text = text.replace(/\./g, "");
  }
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** A Google `Money` ({ currencyCode, units, nanos }) → number, or null. */
function fromMoney(money) {
  if (!money || typeof money !== "object") return null;
  const units = Number(money.units ?? 0);
  const nanos = Number(money.nanos ?? 0);
  if (!Number.isFinite(units) || !Number.isFinite(nanos)) return null;
  return Math.round((units + nanos / 1e9) * 100) / 100;
}

/** BRL amount → Google `Money` as Loggi expects it (units as a string). */
function toMoney(amount) {
  const cents = Math.round(amount * 100);
  return {
    currencyCode: "BRL",
    units: String(Math.floor(cents / 100)),
    nanos: (cents % 100) * 10000000,
  };
}

function formatBrl(amount) {
  return `R$ ${amount.toFixed(2).replace(".", ",")}`;
}

/** Lower case without accents or extra spaces, for lenient matching. */
function fold(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const UF = [
  ["AC", "acre"],
  ["AL", "alagoas"],
  ["AP", "amapa"],
  ["AM", "amazonas"],
  ["BA", "bahia"],
  ["CE", "ceara"],
  ["DF", "distrito federal"],
  ["ES", "espirito santo"],
  ["GO", "goias"],
  ["MA", "maranhao"],
  ["MT", "mato grosso"],
  ["MS", "mato grosso do sul"],
  ["MG", "minas gerais"],
  ["PA", "para"],
  ["PB", "paraiba"],
  ["PR", "parana"],
  ["PE", "pernambuco"],
  ["PI", "piaui"],
  ["RJ", "rio de janeiro"],
  ["RN", "rio grande do norte"],
  ["RS", "rio grande do sul"],
  ["RO", "rondonia"],
  ["RR", "roraima"],
  ["SC", "santa catarina"],
  ["SP", "sao paulo"],
  ["SE", "sergipe"],
  ["TO", "tocantins"],
];

/** A Brazilian state as its two-letter UF ("sp", "São Paulo" → "SP"), or null. */
function normalizeUf(value) {
  const text = fold(value);
  if (!text) return null;
  const hit = UF.find(([code, name]) => code.toLowerCase() === text || name === text);
  return hit ? hit[0] : null;
}

module.exports = {
  ok,
  handle,
  compact,
  clean,
  normalizeCep,
  cepText,
  parseNumber,
  fromMoney,
  toMoney,
  formatBrl,
  fold,
  normalizeUf,
};
