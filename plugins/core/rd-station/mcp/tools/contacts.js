/**
 * rdstation_find_contact: the "who is this customer" step. One lookup across
 * both products that are connected.
 *
 *   Marketing: GET /platform/contacts/{email|phone}, its funnel and recent conversions
 *   CRM:       GET /contacts?email|phone=, then GET /deals/{id} for their deals
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, shapeMarketingContact, shapeDeal, shapeCrmContact } = require("../lib/format");
const { ownContactKeys } = require("../lib/access");
const marketing = require("../lib/marketing");
const crm = require("../lib/crm");

const MAX_DEALS = 5;

async function lookupMarketing(keys) {
  const found = await marketing.findContact(keys);
  if (!found) return { found: false };
  const { contact } = found;
  const ref = contact.uuid ? { uuid: contact.uuid } : { email: contact.email, phone: contact.phone };
  const [funnel, conversions, customFields] = await Promise.all([
    marketing.getFunnel(ref),
    contact.uuid ? marketing.getRecentConversions(contact.uuid) : [],
    marketing.labelCustomFields(contact),
  ]);
  return { found: true, contact: shapeMarketingContact(contact, { funnel, conversions, customFields }) };
}

async function lookupCrm(keys) {
  const contacts = await crm.findContacts(keys);
  if (!contacts.length) return { found: false };
  const [contact] = contacts;
  const summaries = contact.deals || [];
  // Open deals first; the CRM lists a contact's deals oldest first, so newest next.
  const ordered = [
    ...summaries.filter((d) => crm.dealStatus(d) === "open").reverse(),
    ...summaries.filter((d) => crm.dealStatus(d) !== "open").reverse(),
  ];
  const details = await Promise.all(
    ordered.slice(0, MAX_DEALS).map(async (summary) => {
      const deal = await crm.getDeal(summary.id || summary._id);
      return shapeDeal(deal || summary);
    }),
  );
  return {
    found: true,
    contact: shapeCrmContact(contact),
    deals: details,
    ...(ordered.length > MAX_DEALS ? { moreDeals: ordered.length - MAX_DEALS } : {}),
    ...(contacts.length > 1 ? { otherMatchingContacts: contacts.length - 1 } : {}),
  };
}

function summarize(mkt, crmResult) {
  const parts = [];
  if (mkt?.found) {
    const c = mkt.contact;
    parts.push(
      `RD Station Marketing: ${c.name || c.email || c.phone}` +
        (c.lifecycleStage ? `, stage ${c.lifecycleStage}` : "") +
        (c.opportunity ? " (opportunity)" : "") +
        (c.tags?.length ? `, tags: ${c.tags.join(", ")}` : ", no tags") +
        ".",
    );
  } else if (mkt?.error) {
    parts.push(`RD Station Marketing could not be read: ${mkt.error}`);
  } else if (mkt) {
    parts.push("Not in RD Station Marketing.");
  }
  if (crmResult?.found) {
    const open = crmResult.deals.filter((d) => d.status === "open");
    parts.push(
      `RD Station CRM: ${crmResult.contact.name || "contact found"}, ` +
        (crmResult.deals.length
          ? `${open.length} open deal${open.length === 1 ? "" : "s"}` +
            (open[0] ? ` (latest: ${open[0].name}, stage ${open[0].stage || "unknown"})` : "") +
            "."
          : "no deals."),
    );
  } else if (crmResult?.error) {
    parts.push(`RD Station CRM could not be read: ${crmResult.error}`);
  } else if (crmResult) {
    parts.push("Not in RD Station CRM.");
  }
  return parts.join(" ");
}

/** @param {{ marketing: boolean, crm: boolean }} products */
function registerContactTools(server, products) {
  const sources = [products.marketing && "RD Station Marketing", products.crm && "RD Station CRM"]
    .filter(Boolean)
    .join(" and ");

  server.tool(
    "rdstation_find_contact",
    `Find a customer in ${sources} by email or phone. Returns, for each product: ` +
      (products.marketing
        ? "the Marketing profile (name, phones, job title, city/state, tags, lifecycle stage " +
          "Lead / Qualified Lead / Client, opportunity flag, owner, custom fields, latest " +
          "conversions); "
        : "") +
      (products.crm
        ? "the CRM contact and their deals with status (open/won/lost/paused), stage, " +
          "pipeline and owner; "
        : "") +
      "and a summary. Works only for the verified customer of the conversation (their own " +
      "record). If nothing is found" +
      (products.marketing ? ", capture them with rdstation_record_conversion" : "") +
      (products.crm ? ", or open a deal with rdstation_crm_create_deal" : "") +
      ".",
    {
      email: z.string().optional().describe("Customer's email, e.g. ana@example.com."),
      phone: z
        .string()
        .optional()
        .describe("Customer's phone with area code, e.g. +55 11 98765-4321 or 11987654321."),
    },
    handle(async (args, extra) => {
      const { keys } = ownContactKeys(args, extra);
      const settled = await Promise.allSettled([
        products.marketing ? lookupMarketing(keys) : undefined,
        products.crm ? lookupCrm(keys) : undefined,
      ]);
      const failures = settled.filter((s) => s.status === "rejected").map((s) => s.reason);
      // One product failing does not hide what the other knows; both failing is an error.
      if (failures.length && failures.length === [products.marketing, products.crm].filter(Boolean).length) {
        throw failures[0];
      }
      const asResult = (s) =>
        s.status === "fulfilled" ? s.value : { found: false, error: s.reason?.message || String(s.reason) };
      const mkt = products.marketing ? asResult(settled[0]) : undefined;
      const crmResult = products.crm ? asResult(settled[1]) : undefined;
      if (!mkt?.found && !crmResult?.found && failures.length) throw failures[0];
      if (!mkt?.found && !crmResult?.found) {
        const next = [
          products.marketing && "rdstation_record_conversion to capture them as a lead",
          products.crm && "rdstation_crm_create_deal to open a deal",
        ].filter(Boolean);
        throw toolError(
          "NOT_FOUND",
          `No contact with ${[keys.email, keys.phone].filter(Boolean).join(" or ")} in ${sources}. ` +
            `Check the spelling with the customer, or use ${next.join(", or ")}.`,
        );
      }
      return {
        ...(mkt ? { marketing: mkt } : {}),
        ...(crmResult ? { crm: crmResult } : {}),
        summary: summarize(mkt, crmResult),
      };
    }),
  );
}

module.exports = { registerContactTools };
