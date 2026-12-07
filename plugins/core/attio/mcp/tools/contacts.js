/**
 * Contact tools: "who is this customer?" and "keep their details up to date".
 *
 *   attio_get_contact   people query (email, else phone) → person + company + deals
 *                       + list memberships, in parallel
 *   attio_save_contact  people query → assert a new person (by email), or append
 *                       to the existing one (PATCH appends multiselect values)
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const {
  handle,
  clean,
  cleanEmail,
  cleanPhone,
  cleanDomain,
  norm,
  phoneForWrite,
  splitName,
} = require("../lib/format");
const {
  identityOf,
  canSee,
  assertMayAccess,
  keysForAccess,
  keysAsGiven,
  requireKey,
  staffRecordId,
} = require("../lib/access");
const {
  contactsOf,
  personName,
  resolvePerson,
  shapePerson,
  createPerson,
  getCompany,
  shapeCompany,
  findOrCreateCompany,
  isFreeMailDomain,
  dealsOfPerson,
  shapeDeal,
  entriesOf,
  refIds,
  idOf,
} = require("../lib/attio");
const { attioPatch } = require("../lib/client");

const contactKeys = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z
    .string()
    .optional()
    .describe("Customer's phone number with country code, e.g. +55 11 98765-4321"),
  record_id: z
    .string()
    .optional()
    .describe("Attio person record id (staff only), when an earlier tool returned it"),
};

const otherMatchesOf = (others) =>
  others.slice(0, 5).map((p) => ({ id: idOf(p), name: personName(p) }));

function contactSummary(person, company, deals, lists) {
  const open = deals.filter((d) => d.open);
  const parts = [
    `${personName(person) || "This contact"}${company?.name ? ` (${company.name})` : ""}`,
  ];
  parts.push(
    open.length
      ? `${open.length} open deal${open.length > 1 ? "s" : ""}: ` +
          open
            .slice(0, 3)
            .map((d) => `${d.name} (${[d.stage, d.value].filter(Boolean).join(", ")})`)
            .join("; ")
      : "no open deals",
  );
  if (lists.length) parts.push(`on lists: ${lists.join(", ")}`);
  return `${parts.join(" — ")}.`;
}

function registerContactTools(server) {
  server.tool(
    "attio_get_contact",
    "Look up the customer in Attio by email or phone: their person record (name, emails, " +
      "phones, job title), company (name, domains), deals with stage and value (open first) " +
      "and the lists they are on, plus a summary to relay. Runs only for a verified customer " +
      "(their own record) or for staff.",
    contactKeys,
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const keys = keysForAccess(identity, args);
      const recordId = staffRecordId(identity, args);
      if (identity.trust === "staff") requireKey(keys, recordId);

      const { person, others } = await resolvePerson({ recordId, ...keys });
      if (!person) {
        throw toolError(
          "NOT_FOUND",
          "No Attio person has that email or phone. To add them, use attio_save_contact, or " +
            "attio_add_to_list for a sales question.",
        );
      }
      assertMayAccess(identity, person);

      const companyId = refIds(person, "company")[0];
      const [company, { deals, dealsEnabled }, entries] = await Promise.all([
        companyId ? getCompany(companyId) : null,
        dealsOfPerson(idOf(person)),
        entriesOf("people", idOf(person)),
      ]);
      const shapedDeals = deals.slice(0, 10).map(shapeDeal);
      const shapedCompany = shapeCompany(company);
      const lists = [...new Set(entries.map((e) => e.list_api_slug).filter(Boolean))];
      const visibleOthers =
        identity.trust === "staff" ? others : others.filter((p) => canSee(identity, p));

      return {
        person: shapePerson(person),
        ...(shapedCompany ? { company: shapedCompany } : {}),
        deals: shapedDeals,
        ...(dealsEnabled ? {} : { note: "Deals are not activated in this Attio workspace." }),
        lists,
        ...(visibleOthers.length
          ? {
              otherMatches: otherMatchesOf(visibleOthers),
              next: "More than one person has this phone; staff can pass record_id to open another.",
            }
          : {}),
        summary: contactSummary(person, shapedCompany, shapedDeals, lists),
      };
    }),
  );

  server.tool(
    "attio_save_contact",
    "Save the customer's contact in Attio: creates the person when nobody has that email or " +
      "phone, otherwise updates the existing one: a new name or job title, an extra email or " +
      "phone (existing ones are kept), or their company by website domain (found or created). " +
      "Phones need the country code (+55…) or phone_country. Changing an existing person works " +
      "only for a verified customer (their own record) or staff; otherwise record the new " +
      "details with attio_add_note.",
    {
      ...contactKeys,
      phone_country: z
        .string()
        .optional()
        .describe("ISO country of a phone typed without +country code, e.g. BR"),
      name: z.string().optional().describe("Full name, e.g. Ana Lima"),
      new_email: z.string().optional().describe("Another email to add to the person"),
      new_phone: z.string().optional().describe("Another phone number to add to the person"),
      job_title: z.string().optional().describe("Job title, e.g. Head of Operations"),
      company_domain: z
        .string()
        .optional()
        .describe("Company website or domain, e.g. acme.com (finds or creates the company)"),
      company_name: z.string().optional().describe("Company name, used when it is created"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const keys = keysAsGiven(args);
      const recordId = staffRecordId(identity, args);
      requireKey(keys, recordId);
      const name = clean(args.name);
      const newEmail = cleanEmail(args.new_email, "new_email");
      const newPhone = cleanPhone(args.new_phone, "new_phone");
      const jobTitle = clean(args.job_title);
      const domain = cleanDomain(args.company_domain, "company_domain");
      if (domain && isFreeMailDomain(domain)) {
        throw toolError(
          "BAD_INPUT",
          `${domain} is an email provider, not a company. Ask for the company's website.`,
          { details: { field: "company_domain" } },
        );
      }
      // Validate the phone to add before anything is written.
      const newPhoneValue = phoneForWrite(newPhone, args.phone_country, "new_phone");

      const { person, others } = await resolvePerson({ recordId, ...keys });

      if (!person) {
        if (!name) {
          throw toolError("BAD_INPUT", "Ask the customer's name to create their contact.", {
            details: { field: "name" },
          });
        }
        // The phone searched by is written too, so it needs its country now.
        const phoneValue = phoneForWrite(keys.phone, args.phone_country);
        const company = domain ? await findOrCreateCompany(domain, clean(args.company_name)) : null;
        const emails = [keys.email, newEmail].filter(Boolean);
        const phones = [phoneValue, newPhoneValue].filter(Boolean);
        const created = await createPerson({
          name: splitName(name),
          email: emails[0],
          phone: phones[0],
        });
        const extra = {
          ...(emails[1] ? { email_addresses: [emails[1]] } : {}),
          ...(phones[1] ? { phone_numbers: [phones[1]] } : {}),
          ...(jobTitle ? { job_title: jobTitle } : {}),
          ...(company
            ? { company: [{ target_object: "companies", target_record_id: idOf(company.company) }] }
            : {}),
        };
        const saved = Object.keys(extra).length
          ? (
              await attioPatch(`/v2/objects/people/records/${idOf(created)}`, {
                data: { values: extra },
              })
            ).data
          : created;
        return {
          created: true,
          person: shapePerson(saved),
          ...(company ? { company: shapeCompany(company.company) } : {}),
          summary:
            `Added ${name} to Attio` +
            (company
              ? ` at ${shapeCompany(company.company).name}${company.created ? " (new company)" : ""}`
              : "") +
            ".",
        };
      }

      if (identity.trust !== "staff" && !canSee(identity, person)) {
        throw toolError(
          "PRECONDITION",
          "NOT DONE. A person with that email or phone already exists in Attio, and their " +
            "details can only be changed for a verified customer. Record the new details with " +
            "attio_add_note so the team can update them. Do not reveal anything about the " +
            "existing person.",
        );
      }

      const current = contactsOf(person);
      const values = {};
      if (name && norm(name) !== norm(personName(person))) values.name = splitName(name);
      if (newEmail && !current.emails.some((e) => sameEmail(e, newEmail))) {
        values.email_addresses = [newEmail];
      }
      if (newPhone && !current.phones.some((p) => samePhone(p, newPhone))) {
        values.phone_numbers = [newPhoneValue];
      }
      if (jobTitle && jobTitle !== person.values?.job_title?.[0]?.value)
        values.job_title = jobTitle;
      let company = null;
      if (domain) {
        company = await findOrCreateCompany(domain, clean(args.company_name));
        if (idOf(company.company) !== refIds(person, "company")[0]) {
          values.company = [
            { target_object: "companies", target_record_id: idOf(company.company) },
          ];
        }
      }

      if (!Object.keys(values).length) {
        return {
          created: false,
          updated: false,
          person: shapePerson(person),
          summary: `${personName(person) || "The contact"} already has these details; nothing changed.`,
        };
      }
      // PATCH appends to multiselect attributes (emails, phones): nothing existing is removed.
      const updated = await attioPatch(`/v2/objects/people/records/${idOf(person)}`, {
        data: { values },
      });
      const changed = [
        values.name && "name",
        values.email_addresses && "email",
        values.phone_numbers && "phone",
        values.job_title && "job title",
        values.company && `company (${shapeCompany(company.company).name})`,
      ].filter(Boolean);
      return {
        created: false,
        updated: true,
        person: shapePerson(updated.data),
        ...(others.length ? { otherMatches: otherMatchesOf(others) } : {}),
        summary: `Updated ${personName(updated.data) || "the contact"}'s ${changed.join(", ")} in Attio.`,
      };
    }),
  );
}

module.exports = { registerContactTools };
