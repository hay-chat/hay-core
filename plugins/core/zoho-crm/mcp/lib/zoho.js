/**
 * Zoho CRM building blocks the tools share: find the customer (Contact or Lead)
 * by email or phone, read their account, deals and notes, the Deals stage
 * picklist, the CRM's time zone, and shape records for the agent.
 *
 * Field API names are the standard Zoho CRM ones (Contacts, Leads, Accounts,
 * Deals, Notes, Tasks). Custom mandatory fields a merchant added to a layout
 * surface as a MANDATORY_NOT_FOUND refusal that names the field.
 *
 * @see https://www.zoho.com/crm/developer/docs/api/v8/search-records.html
 * @see https://www.zoho.com/crm/developer/docs/api/v8/get-related-records.html
 * @see https://www.zoho.com/crm/developer/docs/api/v8/field-meta.html
 */

const { samePhone, sameEmail, digits } = require("@hay/plugin-sdk/identity");
const { zohoGet, ZohoApiError } = require("./client");
const { compact, excerpt, matchByName, norm } = require("./format");

const CONTACT_FIELDS = [
  "First_Name",
  "Last_Name",
  "Full_Name",
  "Email",
  "Secondary_Email",
  "Phone",
  "Mobile",
  "Title",
  "Account_Name",
  "Mailing_Street",
  "Mailing_City",
  "Mailing_State",
  "Mailing_Zip",
  "Mailing_Country",
  "Owner",
];
const LEAD_FIELDS = [
  "First_Name",
  "Last_Name",
  "Full_Name",
  "Email",
  "Secondary_Email",
  "Phone",
  "Mobile",
  "Company",
  "Designation",
  "Lead_Status",
  "Lead_Source",
  "Street",
  "City",
  "State",
  "Zip_Code",
  "Country",
  "Owner",
];
const DEAL_FIELDS = [
  "Deal_Name",
  "Stage",
  "Pipeline",
  "Amount",
  "Closing_Date",
  "Contact_Name",
  "Account_Name",
  "Owner",
  "Modified_Time",
];

const FIELDS = { Contacts: CONTACT_FIELDS, Leads: LEAD_FIELDS };
/** Zoho module api name → what the agent calls it. */
const KIND = { Contacts: "contact", Leads: "lead" };

// ─────────────────────────────── contacts ───────────────────────────────

/** The emails and phones on a Contact or Lead, for identity checks. */
function contactsOf(record) {
  return {
    emails: [record?.Email, record?.Secondary_Email].filter(Boolean),
    phones: [record?.Phone, record?.Mobile].filter(Boolean),
  };
}

const fullName = (record) =>
  record?.Full_Name ||
  [record?.First_Name, record?.Last_Name].filter(Boolean).join(" ") ||
  record?.Email ||
  "(no name)";

/** A Contact or Lead as the agent needs it. */
function shapeRecord(record, module) {
  const isLead = module === "Leads";
  const address = isLead
    ? [record.Street, record.City, record.State, record.Zip_Code, record.Country]
    : [
        record.Mailing_Street,
        record.Mailing_City,
        record.Mailing_State,
        record.Mailing_Zip,
        record.Mailing_Country,
      ];
  return compact({
    id: record.id,
    type: KIND[module],
    name: fullName(record),
    email: record.Email,
    secondaryEmail: record.Secondary_Email,
    phone: record.Phone,
    mobile: record.Mobile,
    jobTitle: isLead ? record.Designation : record.Title,
    company: isLead ? record.Company : record.Account_Name?.name,
    accountId: isLead ? undefined : record.Account_Name?.id,
    leadStatus: isLead ? record.Lead_Status : undefined,
    leadSource: isLead ? record.Lead_Source : undefined,
    address: address.filter(Boolean).join(", "),
    owner: record.Owner?.name,
  });
}

/** Characters Zoho's search criteria need escaped with a backslash. */
const escapeCriteria = (value) => String(value).replace(/([(),\\])/g, "\\$1");

/** Search one module; [] when nothing matches (Zoho answers 204) or the value is refused. */
async function search(module, query) {
  try {
    const res = await zohoGet(`/${module}/search`, {
      ...query,
      ...(FIELDS[module] ? { fields: FIELDS[module] } : {}),
      per_page: 10,
    });
    return res?.data ?? [];
  } catch (err) {
    // INVALID_DATA: Zoho refuses some characters or too-short values; treat as no match.
    if (err instanceof ZohoApiError && err.zohoCode === "INVALID_DATA") return [];
    throw err;
  }
}

/**
 * Records in `module` with this email or phone. Phone search is tried as typed
 * (without brackets) and then as digits only, and results are kept only when a
 * phone on them really matches, since stored numbers are formatted many ways.
 * TODO(verify): how Zoho's `phone` search normalises formatting, on a live account.
 */
async function findByContact(module, { email, phone }) {
  if (email) {
    const found = await search(module, { email });
    const exact = found.filter((r) => contactsOf(r).emails.some((e) => sameEmail(e, email)));
    if (exact.length) return exact;
  }
  if (phone) {
    const typed = phone.replace(/[()]/g, "").trim();
    const variants = [typed, digits(phone)].filter((v, i, all) => v && all.indexOf(v) === i);
    for (const value of variants) {
      const found = await search(module, { phone: value });
      const exact = found.filter((r) => contactsOf(r).phones.some((p) => samePhone(p, phone)));
      if (exact.length) return exact;
    }
  }
  return [];
}

/** One record by id, or null when it does not exist. */
async function getRecord(module, id) {
  try {
    const res = await zohoGet(`/${module}/${encodeURIComponent(id)}`);
    return res?.data?.[0] ?? null;
  } catch (err) {
    if (err instanceof ZohoApiError && (err.notFound || err.zohoCode === "INVALID_DATA")) {
      return null;
    }
    throw err;
  }
}

/**
 * The customer with this email or phone: a Contact when there is one, else an
 * unconverted Lead. `recordId` (staff only, checked by the caller) opens a
 * record directly. Returns `{ record, module, others }`; `others` are further
 * matches (the caller decides what may be shown).
 */
async function resolveCustomer({ recordId, email, phone }) {
  if (recordId !== undefined && recordId !== null && String(recordId).trim() !== "") {
    const id = String(recordId).trim();
    const contact = await getRecord("Contacts", id);
    if (contact) return { record: contact, module: "Contacts", others: [] };
    const lead = await getRecord("Leads", id);
    if (lead) return { record: lead, module: "Leads", others: [] };
    return { record: null, module: null, others: [] };
  }
  const [contacts, leads] = await Promise.all([
    findByContact("Contacts", { email, phone }),
    findByContact("Leads", { email, phone }),
  ]);
  if (contacts.length) {
    return {
      record: contacts[0],
      module: "Contacts",
      others: [
        ...contacts.slice(1).map((r) => ({ record: r, module: "Contacts" })),
        ...leads.map((r) => ({ record: r, module: "Leads" })),
      ],
    };
  }
  if (leads.length) {
    return {
      record: leads[0],
      module: "Leads",
      others: leads.slice(1).map((r) => ({ record: r, module: "Leads" })),
    };
  }
  return { record: null, module: null, others: [] };
}

// ─────────────────────────────── deals ───────────────────────────────

/** Stage names that mean a deal is finished. */
const CLOSED_STAGE = /\b(closed|won|lost|fechad[oa]|ganh[oa]|perdid[oa])\b/;
const isClosedStage = (stage) => CLOSED_STAGE.test(norm(stage));

function shapeDeal(deal) {
  return compact({
    id: deal.id,
    name: deal.Deal_Name,
    stage: deal.Stage,
    pipeline: typeof deal.Pipeline === "object" ? deal.Pipeline?.name : deal.Pipeline,
    open: deal.Stage ? !isClosedStage(deal.Stage) : undefined,
    amount: deal.Amount,
    closingDate: deal.Closing_Date,
    account: deal.Account_Name?.name,
    owner: deal.Owner?.name,
  });
}

/** The contact's deals (related list), open ones first. */
async function listDeals(contactId) {
  const res = await zohoGet(`/Contacts/${encodeURIComponent(contactId)}/Deals`, {
    fields: DEAL_FIELDS,
    per_page: 20,
  });
  const deals = res?.data ?? [];
  const openFirst = (d) => (isClosedStage(d.Stage) ? 1 : 0);
  return deals.slice().sort((a, b) => openFirst(a) - openFirst(b));
}

/**
 * The deal the customer means: by id or name among their deals, or their only
 * open deal when no name is given. Returns `{ deal, candidates }`.
 */
function pickDeal(deals, query) {
  if (query !== undefined && query !== null && String(query).trim() !== "") {
    const { match, candidates } = matchByName(deals, query, (d) => d.Deal_Name);
    return { deal: match, candidates };
  }
  const open = deals.filter((d) => !isClosedStage(d.Stage));
  return open.length === 1 ? { deal: open[0], candidates: open } : { deal: null, candidates: open };
}

// ─────────────────────────────── metadata ───────────────────────────────

let stageCache = null;
let orgCache = null;

/** The Deals Stage picklist, in Zoho's order: [{ name, value }]. */
async function dealStages() {
  if (stageCache) return stageCache;
  const res = await zohoGet("/settings/fields", { module: "Deals" });
  const field = (res?.fields ?? []).find((f) => f.api_name === "Stage");
  const values = (field?.pick_list_values ?? [])
    .filter((v) => v.type !== "unused")
    .sort((a, b) => (a.sequence_number ?? 0) - (b.sequence_number ?? 0))
    .map((v) => ({ id: v.id, name: v.display_value, value: v.actual_value ?? v.display_value }))
    .filter((v) => v.name && v.name !== "-None-");
  stageCache = values;
  return values;
}

/** Match what the agent said ("proposal", "negociação") to a stage. */
function matchStage(stages, query) {
  return matchByName(stages, query, (s) => s.name);
}

/** The CRM organization's time zone (for "tomorrow"), or undefined. */
async function orgTimeZone() {
  if (orgCache) return orgCache.timeZone;
  try {
    const res = await zohoGet("/org");
    orgCache = { timeZone: res?.org?.[0]?.time_zone };
  } catch {
    // The org read is a convenience; dates fall back to UTC.
    orgCache = { timeZone: undefined };
  }
  return orgCache.timeZone;
}

// ─────────────────────────────── notes ───────────────────────────────

/** The 3 most recent notes on a record, as plain text. */
async function listRecentNotes(module, id) {
  const res = await zohoGet(`/${module}/${encodeURIComponent(id)}/Notes`, {
    fields: ["Note_Title", "Note_Content", "Created_Time"],
    per_page: 3,
  });
  return (res?.data ?? []).slice(0, 3).map((note) =>
    compact({
      createdAt: note.Created_Time,
      title: note.Note_Title,
      text: excerpt(note.Note_Content),
    }),
  );
}

function resetCaches() {
  stageCache = null;
  orgCache = null;
}

module.exports = {
  CONTACT_FIELDS,
  LEAD_FIELDS,
  DEAL_FIELDS,
  KIND,
  contactsOf,
  fullName,
  shapeRecord,
  escapeCriteria,
  search,
  findByContact,
  getRecord,
  resolveCustomer,
  isClosedStage,
  shapeDeal,
  listDeals,
  pickDeal,
  dealStages,
  matchStage,
  orgTimeZone,
  listRecentNotes,
  resetCaches,
};
