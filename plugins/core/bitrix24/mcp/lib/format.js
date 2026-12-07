/**
 * Response helpers and input/record normalisation for the Bitrix24 tools.
 */

const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { digits } = require("@hay/plugin-sdk/identity");
const { redact } = require("./client");

function ok(payload) {
  return { content: [{ type: "text", text: redact(JSON.stringify(payload ?? null, null, 2)) }] };
}

/** MCP error result `{ code, retryable, message, details? }`, with the webhook redacted. */
function fail(err) {
  const res = toolErrorResult(err);
  res.content[0].text = redact(res.content[0].text);
  return res;
}

/** Trimmed, lower-cased email, or undefined when it does not look like one. */
function cleanEmail(value) {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

/** A phone as typed, trimmed, or undefined when it has fewer than 8 digits. */
function cleanPhone(value) {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const phone = String(value).trim();
  return digits(phone).length >= 8 ? phone : undefined;
}

/** Positive integer id from a number or numeric string, else undefined. */
function cleanId(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(String(value).trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Values of a classic multifield (`EMAIL`/`PHONE`: `[{ ID, VALUE, VALUE_TYPE }]`). */
function multiValues(field) {
  return (Array.isArray(field) ? field : [])
    .map((item) => (typeof item?.VALUE === "string" ? item.VALUE.trim() : ""))
    .filter(Boolean);
}

/** Emails and phones on a contact or lead, for identity checks. */
function contactsOf(record) {
  return { emails: multiValues(record?.EMAIL), phones: multiValues(record?.PHONE) };
}

function fullName(record) {
  return (
    [record?.NAME, record?.SECOND_NAME, record?.LAST_NAME]
      .map((part) => (typeof part === "string" ? part.trim() : ""))
      .filter(Boolean)
      .join(" ") || null
  );
}

const orNull = (value) =>
  value === undefined || value === null || value === "" ? null : value;

function summarizeContact(contact) {
  return {
    id: Number(contact.ID),
    name: fullName(contact),
    position: orNull(contact.POST),
    emails: multiValues(contact.EMAIL),
    phones: multiValues(contact.PHONE),
    companyId: cleanId(contact.COMPANY_ID) ?? null,
    createdAt: orNull(contact.DATE_CREATE),
    lastActivityAt: orNull(contact.LAST_ACTIVITY_TIME),
  };
}

const LEAD_SEMANTICS = { P: "open", S: "converted", F: "junk" };

function summarizeLead(lead) {
  return {
    id: Number(lead.ID),
    title: orNull(lead.TITLE),
    name: fullName(lead),
    status: orNull(lead.STATUS_ID),
    state: LEAD_SEMANTICS[lead.STATUS_SEMANTIC_ID] || "open",
    emails: multiValues(lead.EMAIL),
    phones: multiValues(lead.PHONE),
    contactId: cleanId(lead.CONTACT_ID) ?? null,
    createdAt: orNull(lead.DATE_CREATE),
  };
}

const DEAL_SEMANTICS = { P: "open", S: "won", F: "lost" };

/** Closed deals are won or lost; `crm.item.*` returns `closed` as "Y"/"N" or a boolean. */
const isClosed = (deal) =>
  deal.closed === "Y" || deal.closed === true || ["S", "F"].includes(deal.stageSemanticId);

/** A deal from `crm.item.*` (camelCase fields). `stages` maps stage id → name. */
function summarizeDeal(deal, stages = {}) {
  const amount = Number(deal.opportunity);
  return {
    id: Number(deal.id),
    title: orNull(deal.title),
    stage: stages[deal.stageId] || orNull(deal.stageId),
    stageId: orNull(deal.stageId),
    pipelineId: Number(deal.categoryId ?? 0),
    state: DEAL_SEMANTICS[deal.stageSemanticId] || (isClosed(deal) ? "closed" : "open"),
    amount:
      Number.isFinite(amount) && amount > 0
        ? { value: amount, currency: deal.currencyId || null }
        : null,
    createdAt: orNull(deal.createdTime),
  };
}

/** Lower-case, strip accents and surrounding space, for lenient name matching. */
function fold(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

module.exports = {
  ok,
  fail,
  cleanEmail,
  cleanPhone,
  cleanId,
  multiValues,
  contactsOf,
  fullName,
  summarizeContact,
  summarizeLead,
  summarizeDeal,
  isClosed,
  fold,
};
