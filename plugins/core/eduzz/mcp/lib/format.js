/** Small output helpers shared by the tools. */

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

/** Lower-case, trimmed, accents stripped: for lenient name matching. */
const fold = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();

const formatMoney = (amount, currency) =>
  amount === null || amount === undefined
    ? "amount unknown"
    : `${currency || ""} ${Number(amount).toFixed(2)}`.trim();

/** YYYY-MM-DD of an ISO date-time (null when missing). */
const day = (iso) => (iso ? String(iso).slice(0, 10) : null);

module.exports = { ok, fold, formatMoney, day };
