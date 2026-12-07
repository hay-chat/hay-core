/**
 * Customer tools: recognise who is writing (contacts + leads + open deals in
 * one call) and keep their contact details up to date.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const { bitrix } = require("../lib/client");
const {
  ok,
  fail,
  cleanEmail,
  cleanPhone,
  cleanId,
  fullName,
  summarizeContact,
  summarizeLead,
  summarizeDeal,
} = require("../lib/format");
const { findPeople, getContact, dealsOfContact, stageNames } = require("../lib/crm");
const {
  identityOf,
  assertMayAccess,
  keysForAccess,
  requireKey,
  contactToChange,
} = require("../lib/access");

const EMAIL_ARG = z
  .string()
  .optional()
  .describe("Customer's email, as they typed it, e.g. ' Ana@Example.com '.");
const PHONE_ARG = z
  .string()
  .optional()
  .describe("Customer's phone in any format, e.g. '+55 11 98765-4321'.");
const CONTACT_ID_ARG = z
  .union([z.string(), z.number()])
  .optional()
  .describe("Bitrix24 contact id, if you already have it (team members only).");

/** Open deals of a contact with stage names, newest first (max 5). */
async function openDeals(contactId) {
  const { items, total } = await dealsOfContact(contactId, { openOnly: true });
  const shown = items.slice(0, 5);
  const pipelines = [...new Set(shown.map((d) => Number(d.categoryId ?? 0)))];
  const names = Object.assign({}, ...(await Promise.all(pipelines.map(stageNames))));
  return { deals: shown.map((d) => summarizeDeal(d, names)), more: Math.max(0, total - shown.length) };
}

function registerCustomerTools(server) {
  server.tool(
    "bitrix24_find_customer",
    "Recognise the customer in Bitrix24 CRM by email or phone: returns their contact(s) with " +
      "details, their open deals (with stage) and any leads, in one call. found=false when " +
      "nothing matches (then capture them with bitrix24_create_lead).",
    { email: EMAIL_ARG, phone: PHONE_ARG, contact_id: CONTACT_ID_ARG },
    async (args, extra) => {
      try {
        const identity = identityOf(extra);
        const keys = keysForAccess(identity, args);
        const contactId = identity.trust === "staff" ? cleanId(args.contact_id) : undefined;
        requireKey(keys, contactId);

        let contacts;
        let leads;
        let moreContacts = false;
        if (contactId) {
          contacts = [await getContact(contactId)];
          leads = [];
        } else {
          ({ contacts, leads, moreContacts } = await findPeople(keys));
        }
        for (const record of [...contacts, ...leads]) assertMayAccess(identity, record);

        if (!contacts.length && !leads.length) {
          return ok({
            found: false,
            summary:
              "No contact or lead in Bitrix24 has that email/phone. If they are a new prospect, " +
              "use bitrix24_create_lead.",
          });
        }

        const withDeals = await Promise.all(
          contacts.slice(0, 3).map(async (c) => ({ ...summarizeContact(c), openDeals: await openDeals(Number(c.ID)) })),
        );
        const restContacts = contacts.slice(3).map(summarizeContact);
        const leadSummaries = leads.map(summarizeLead);
        const first = withDeals[0];
        const name = fullName(contacts[0] || leads[0]) || "the customer";
        const summary = first
          ? `${name} is a Bitrix24 contact (#${first.id}) with ${first.openDeals.deals.length + first.openDeals.more} open deal(s)` +
            (leadSummaries.length ? ` and ${leadSummaries.length} lead(s).` : ".")
          : `${name} is not a contact yet but has ${leadSummaries.length} lead(s) in Bitrix24.`;

        return ok({
          found: true,
          summary,
          contacts: [...withDeals, ...restContacts],
          leads: leadSummaries,
          ...(contacts.length > 1 || moreContacts
            ? { note: "Several contacts match; confirm with the customer which one this is." }
            : {}),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "bitrix24_update_contact",
    "Update the customer's Bitrix24 contact: name, job title, and add or remove an email or " +
      "phone. Finds the contact by the customer's email/phone. Only the fields you pass change.",
    {
      email: EMAIL_ARG,
      phone: PHONE_ARG,
      contact_id: CONTACT_ID_ARG,
      first_name: z.string().optional().describe("New first name, e.g. 'Ana'."),
      last_name: z.string().optional().describe("New last name, e.g. 'Souza'."),
      position: z.string().optional().describe("New job title, e.g. 'Purchasing manager'."),
      add_email: z.string().optional().describe("Email to add, e.g. 'ana.souza@newco.com'."),
      add_phone: z.string().optional().describe("Phone to add, e.g. '+55 21 99876-5432'."),
      remove_email: z.string().optional().describe("Email on the contact to remove."),
      remove_phone: z.string().optional().describe("Phone on the contact to remove."),
    },
    async (args, extra) => {
      try {
        const identity = identityOf(extra);
        const fields = {};
        if (args.first_name?.trim()) fields.NAME = args.first_name.trim();
        if (args.last_name?.trim()) fields.LAST_NAME = args.last_name.trim();
        if (args.position?.trim()) fields.POST = args.position.trim();

        const addEmail = args.add_email !== undefined ? cleanEmail(args.add_email) : undefined;
        if (args.add_email !== undefined && !addEmail) {
          throw toolError("BAD_INPUT", `"${args.add_email}" is not a valid email. Ask the customer to check it.`);
        }
        const addPhone = args.add_phone !== undefined ? cleanPhone(args.add_phone) : undefined;
        if (args.add_phone !== undefined && !addPhone) {
          throw toolError("BAD_INPUT", "That phone number is too short. Ask for it with the area code.");
        }
        const wantsChange =
          Object.keys(fields).length || addEmail || addPhone || args.remove_email || args.remove_phone;
        if (!wantsChange) {
          throw toolError("BAD_INPUT", "Nothing to change. Pass at least one new value.");
        }

        const contact = await contactToChange(identity, args);
        const changes = [];
        const emails = [];
        const phones = [];
        if (addEmail) {
          if ((contact.EMAIL || []).some((e) => sameEmail(e.VALUE, addEmail))) {
            changes.push(`${addEmail} was already on the contact`);
          } else {
            emails.push({ VALUE: addEmail, VALUE_TYPE: "WORK" });
            changes.push(`added email ${addEmail}`);
          }
        }
        if (args.remove_email) {
          const hit = (contact.EMAIL || []).find((e) => sameEmail(e.VALUE, args.remove_email));
          if (!hit) throw toolError("BAD_INPUT", `${args.remove_email.trim()} is not on this contact; nothing removed.`);
          emails.push({ ID: hit.ID, DELETE: "Y" });
          changes.push(`removed email ${hit.VALUE}`);
        }
        if (addPhone) {
          if ((contact.PHONE || []).some((p) => samePhone(p.VALUE, addPhone))) {
            changes.push(`${addPhone} was already on the contact`);
          } else {
            phones.push({ VALUE: addPhone, VALUE_TYPE: "WORK" });
            changes.push(`added phone ${addPhone}`);
          }
        }
        if (args.remove_phone) {
          const hit = (contact.PHONE || []).find((p) => samePhone(p.VALUE, args.remove_phone));
          if (!hit) throw toolError("BAD_INPUT", "That phone is not on this contact; nothing removed.");
          phones.push({ ID: hit.ID, DELETE: "Y" });
          changes.push(`removed phone ${hit.VALUE}`);
        }
        if (emails.length) fields.EMAIL = emails;
        if (phones.length) fields.PHONE = phones;
        if (fields.NAME) changes.push(`first name → ${fields.NAME}`);
        if (fields.LAST_NAME) changes.push(`last name → ${fields.LAST_NAME}`);
        if (fields.POST) changes.push(`job title → ${fields.POST}`);

        if (!Object.keys(fields).length) {
          return ok({ updated: false, contactId: Number(contact.ID), summary: `No change needed: ${changes.join("; ")}.` });
        }
        // https://apidocs.bitrix24.com/api-reference/crm/contacts/crm-contact-update.html
        await bitrix("crm.contact.update", {
          id: Number(contact.ID),
          fields,
          params: { REGISTER_HISTORY_EVENT: "Y" },
        });
        return ok({
          updated: true,
          contactId: Number(contact.ID),
          summary: `Updated ${fullName(contact) || "the contact"} in Bitrix24: ${changes.join("; ")}.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerCustomerTools };
