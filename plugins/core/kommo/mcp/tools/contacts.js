/**
 * Contact tools: "is this customer in our CRM?" and "what is going on with them?".
 *
 *   kommo_find_contact  contacts?query= (email, else phone variants) → exact matches
 *   kommo_get_contact   contact → its leads (with contacts) + pipelines/stages, in parallel
 *
 * Both run only for staff or the verified customer (their own record).
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle } = require("../lib/format");
const { identityOf, contactToRead } = require("../lib/access");
const { shapeContact, leadIdsOf, getLeads, shapeLead, accountRefs } = require("../lib/kommo");

const contactKeys = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z.string().optional().describe("Customer's phone number with area code, any format"),
};

const contactIdArg = {
  contact_id: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Kommo contact id (staff only), when an earlier tool returned it"),
};

const NOT_FOUND_NEXT =
  "No Kommo contact has that email or phone. For a sales question use kommo_create_lead, " +
  "which also creates the contact.";

function leadsSummary(leads) {
  const open = leads.filter((l) => l.status === "open");
  if (!open.length) return leads.length ? "no open leads" : "no leads";
  return (
    `${open.length} open lead${open.length > 1 ? "s" : ""}: ` +
    open
      .slice(0, 3)
      .map((l) => `${l.name} (${[l.stage, l.value].filter(Boolean).join(", ")})`)
      .join("; ")
  );
}

function registerContactTools(server) {
  server.tool(
    "kommo_find_contact",
    "Check whether the customer is in Kommo, by email or phone (any format). Returns the " +
      "matching contacts (name, emails, phones, number of leads) and a summary. Runs only for " +
      "a verified customer (their own record) or for staff. Use kommo_get_contact for their " +
      "leads and stages.",
    contactKeys,
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const { contact, others } = await contactToRead(identity, args);
      if (!contact) {
        return { found: false, contacts: [], summary: NOT_FOUND_NEXT };
      }
      const all = [contact, ...others].slice(0, 5);
      return {
        found: true,
        contacts: all.map((c) => ({ ...shapeContact(c), leadCount: leadIdsOf(c).length })),
        ...(all.length > 1
          ? { next: "More than one contact matches; pass contact_id to kommo_get_contact." }
          : {}),
        summary:
          all.length === 1
            ? `Found ${contact.name} in Kommo (${leadIdsOf(contact).length} lead(s)).`
            : `Found ${all.length} Kommo contacts with that email or phone: ` +
              `${all.map((c) => c.name).join(", ")}.`,
      };
    }),
  );

  server.tool(
    "kommo_get_contact",
    "Look up the customer in Kommo by email or phone and return their contact details and " +
      "their leads (name, pipeline, stage, value, open / won / lost; open first), plus a " +
      "summary to relay. Runs only for a verified customer (their own record) or for staff.",
    { ...contactKeys, ...contactIdArg },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const { contact, others } = await contactToRead(identity, args);
      if (!contact) throw toolError("NOT_FOUND", NOT_FOUND_NEXT);

      const [refs, leads] = await Promise.all([accountRefs(), getLeads(leadIdsOf(contact))]);
      const shaped = leads
        .map((lead) => shapeLead(lead, refs))
        .sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open"))
        .slice(0, 10);

      return {
        contact: shapeContact(contact),
        leads: shaped,
        ...(leads.length > shaped.length
          ? { moreLeads: `${leads.length - shaped.length} older leads not shown.` }
          : {}),
        ...(others.length
          ? {
              otherMatches: others.slice(0, 5).map((c) => ({ id: c.id, name: c.name })),
              next: "More than one contact has this email or phone; pass contact_id to open another.",
            }
          : {}),
        summary: `${contact.name} — ${leadsSummary(shaped)}.`,
      };
    }),
  );
}

module.exports = { registerContactTools, contactKeys };
