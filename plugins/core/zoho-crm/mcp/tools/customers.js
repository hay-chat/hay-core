/**
 * Customer tools: "who is this customer?" and "keep their details up to date".
 *
 *   zoho_crm_get_customer     Contacts + Leads search by email/phone → record
 *                             + deals (contacts) + recent notes, in parallel
 *   zoho_crm_update_contact   resolve → (find or create the Account) → PUT the
 *                             changed fields only
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const {
  handle,
  clean,
  cleanEmail,
  cleanPhone,
  norm,
  splitName,
  compact,
} = require("../lib/format");
const { identityOf, canSee, customerToChange } = require("../lib/access");
const {
  KIND,
  fullName,
  shapeRecord,
  shapeDeal,
  listDeals,
  listRecentNotes,
  search,
  escapeCriteria,
} = require("../lib/zoho");
const { zohoPost, zohoPut } = require("../lib/client");

const customerKeys = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z.string().optional().describe("Customer's phone number with area code, any format"),
  record_id: z
    .string()
    .optional()
    .describe("Zoho CRM Contact or Lead id, when an earlier tool returned it (staff only)"),
};

const otherMatchesOf = (others) =>
  others.slice(0, 5).map(({ record, module }) => ({
    id: record.id,
    type: KIND[module],
    name: fullName(record),
  }));

function customerSummary(shaped, deals) {
  const parts = [
    `${shaped.name} is a Zoho CRM ${shaped.type}${shaped.company ? ` at ${shaped.company}` : ""}`,
  ];
  if (shaped.type === "lead" && shaped.leadStatus) parts.push(`lead status: ${shaped.leadStatus}`);
  if (deals) {
    const open = deals.filter((d) => d.open);
    parts.push(
      open.length
        ? `${open.length} open deal${open.length > 1 ? "s" : ""}: ` +
            open
              .slice(0, 3)
              .map((d) => `${d.name} (${[d.stage, d.amount].filter(Boolean).join(", ")})`)
              .join("; ")
        : "no open deals",
    );
  }
  return `${parts.join(" — ")}.`;
}

/** The Account (company) with this name, created when there is none. */
async function findOrCreateAccount(name) {
  const found = await search("Accounts", {
    criteria: `(Account_Name:equals:${escapeCriteria(name)})`,
  });
  const exact = found.find((a) => norm(a.Account_Name) === norm(name));
  if (exact) return { id: exact.id, name: exact.Account_Name, created: false };
  const created = await zohoPost("/Accounts", { Account_Name: name });
  return { id: created.id, name, created: true };
}

function registerCustomerTools(server) {
  server.tool(
    "zoho_crm_get_customer",
    "Look up the customer in Zoho CRM by email or phone: their Contact (or Lead, when they are " +
      "not a contact yet) with name, company, job title, phone and address; for a contact, " +
      "their deals with stage, amount and closing date (open first); plus a summary to relay. " +
      "Runs only for a verified customer (their own record) or for staff. Set include_notes to " +
      "also read the last 3 internal notes; those are for you, not to be read out.",
    {
      ...customerKeys,
      include_notes: z
        .boolean()
        .optional()
        .describe("Also return the 3 most recent internal notes (default false)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const { record, module, others } = await customerToChange(identity, args);
      if (!record) {
        throw toolError(
          "NOT_FOUND",
          "No Zoho CRM contact or lead has that email or phone. For a sales question, use " +
            "zoho_crm_create_lead to pass it to the team.",
        );
      }

      const shaped = shapeRecord(record, module);
      const [deals, notes] = await Promise.all([
        module === "Contacts" ? listDeals(record.id) : null,
        args.include_notes ? listRecentNotes(module, record.id) : null,
      ]);
      const shapedDeals = deals ? deals.slice(0, 10).map(shapeDeal) : null;
      const visibleOthers =
        identity.trust === "staff"
          ? others
          : others.filter(({ record: other }) => canSee(identity, other));

      return compact({
        customer: shaped,
        deals: shapedDeals ?? undefined,
        recentNotes: notes ?? undefined,
        otherMatches: visibleOthers.length ? otherMatchesOf(visibleOthers) : undefined,
        next: visibleOthers.length
          ? "More than one record has this email or phone; staff can pass record_id to open another."
          : module === "Leads"
            ? "This is a lead, not a contact yet: deals are opened once the team converts it."
            : undefined,
        summary: customerSummary(shaped, shapedDeals),
      });
    }),
  );

  server.tool(
    "zoho_crm_update_contact",
    "Update the customer's own details in Zoho CRM (their Contact, or their Lead when they are " +
      "not a contact yet): name, email, phone, mobile, job title, company and address. Only the " +
      "fields you pass change. Works only for a verified customer (their own record) or staff; " +
      "otherwise record the new details with zoho_crm_add_note so the team can update them.",
    {
      ...customerKeys,
      name: z.string().optional().describe("Full name, e.g. Ana Lima"),
      new_email: z.string().optional().describe("New main email address"),
      new_phone: z.string().optional().describe("New phone number"),
      mobile: z.string().optional().describe("New mobile number"),
      job_title: z.string().optional().describe("Job title, e.g. Head of Operations"),
      company: z
        .string()
        .optional()
        .describe("Company name, e.g. Acme Ltd (links or creates the Account for a contact)"),
      street: z.string().optional().describe("Street and number"),
      city: z.string().optional().describe("City"),
      state: z.string().optional().describe("State or region"),
      zip: z.string().optional().describe("Postal code"),
      country: z.string().optional().describe("Country"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const newEmail = cleanEmail(args.new_email, "new_email");
      const newPhone = cleanPhone(args.new_phone, "new_phone");
      const mobile = cleanPhone(args.mobile, "mobile");
      const { record, module } = await customerToChange(identity, args);
      if (!record) {
        throw toolError(
          "NOT_FOUND",
          "No Zoho CRM contact or lead has that email or phone, so there is nothing to update. " +
            "For a new customer with a sales question, use zoho_crm_create_lead.",
        );
      }

      const isLead = module === "Leads";
      const update = {};
      const changed = [];
      const name = clean(args.name);
      if (name && norm(name) !== norm(fullName(record))) {
        // A one-word name clears the old first name instead of keeping half of it.
        Object.assign(update, { First_Name: null, ...splitName(name) });
        changed.push("name");
      }
      if (newEmail && !sameEmail(newEmail, record.Email)) {
        update.Email = newEmail;
        // Keep the old address reachable when the second slot is free.
        if (record.Email && !record.Secondary_Email) update.Secondary_Email = record.Email;
        changed.push("email");
      }
      if (newPhone && !samePhone(newPhone, record.Phone)) {
        update.Phone = newPhone;
        changed.push("phone");
      }
      if (mobile && !samePhone(mobile, record.Mobile)) {
        update.Mobile = mobile;
        changed.push("mobile");
      }
      const title = clean(args.job_title);
      const titleField = isLead ? "Designation" : "Title";
      if (title && norm(title) !== norm(record[titleField])) {
        update[titleField] = title;
        changed.push("job title");
      }

      const company = clean(args.company);
      let account = null;
      if (company && isLead && norm(company) !== norm(record.Company)) {
        update.Company = company;
        changed.push("company");
      } else if (company && !isLead && norm(company) !== norm(record.Account_Name?.name)) {
        account = await findOrCreateAccount(company);
        update.Account_Name = { id: account.id };
        changed.push(`company (${account.name}${account.created ? ", new account" : ""})`);
      }

      const addressFields = isLead
        ? { street: "Street", city: "City", state: "State", zip: "Zip_Code", country: "Country" }
        : {
            street: "Mailing_Street",
            city: "Mailing_City",
            state: "Mailing_State",
            zip: "Mailing_Zip",
            country: "Mailing_Country",
          };
      let addressChanged = false;
      for (const [arg, field] of Object.entries(addressFields)) {
        const value = clean(args[arg]);
        if (value && norm(value) !== norm(record[field])) {
          update[field] = value;
          addressChanged = true;
        }
      }
      if (addressChanged) changed.push("address");

      const label = fullName(record);
      if (!changed.length) {
        return {
          updated: false,
          customer: shapeRecord(record, module),
          summary: `${label}'s Zoho CRM ${KIND[module]} already has these details; nothing changed.`,
        };
      }
      await zohoPut(`/${module}/${encodeURIComponent(record.id)}`, update);
      const after = { ...record, ...update, Full_Name: undefined };
      if (account) after.Account_Name = { id: account.id, name: account.name };
      return {
        updated: true,
        customer: shapeRecord(after, module),
        summary: `Updated ${label}'s ${changed.join(", ")} in Zoho CRM.`,
      };
    }),
  );
}

module.exports = { registerCustomerTools };
