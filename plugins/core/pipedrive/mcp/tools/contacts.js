/**
 * Contact tools: "who is this customer?" and "keep their details up to date".
 *
 *   pipedrive_get_contact   persons/search → person + organization + deals + leads
 *                           + open activities (+ recent notes), in parallel
 *   pipedrive_save_contact  persons/search → create (with organization) or update
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const { handle, clean, cleanEmail, cleanPhone, norm, toNoteHtml } = require("../lib/format");
const {
  identityOf,
  canSee,
  assertMayAccess,
  keysForAccess,
  keysAsGiven,
  ownsKeys,
  labelUnverified,
  requireKey,
} = require("../lib/access");
const {
  contactsOf,
  resolvePerson,
  shapePerson,
  getOrganization,
  shapeOrganization,
  findOrCreateOrganization,
  pipelineRefs,
  listDeals,
  shapeDeal,
  listLeads,
  shapeLead,
  listOpenActivities,
  listRecentNotes,
} = require("../lib/pipedrive");
const { pdPost, pdPatch } = require("../lib/client");

/** The one answer a blind caller gets from pipedrive_save_contact, whatever was in Pipedrive. */
const PASSED_ON = {
  saved: true,
  summary: "Passed the contact details to the team in Pipedrive.",
};

/** The details a blind caller gave, as a note for the team on the existing contact. */
function detailsNote({ name, keys, newEmail, newPhone, company }) {
  const lines = [
    "Contact details given in the chat:",
    name && `Name: ${name}`,
    keys.email && `Email: ${keys.email}`,
    keys.phone && `Phone: ${keys.phone}`,
    newEmail && `New email: ${newEmail}`,
    newPhone && `New phone: ${newPhone}`,
    company && `Company: ${company}`,
  ].filter(Boolean);
  return labelUnverified(lines.join("\n"));
}

const contactKeys = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z.string().optional().describe("Customer's phone number with area code, any format"),
  person_id: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Pipedrive person id, when an earlier tool returned it"),
};

const otherMatchesOf = (others) =>
  others.slice(0, 5).map((p) => ({ id: p.id, name: p.name, organization: p.organization?.name }));

function contactSummary(person, organization, deals, activities) {
  const open = deals.filter((d) => d.status === "open");
  const parts = [`${person.name}${organization ? ` (${organization.name})` : ""}`];
  parts.push(
    open.length
      ? `${open.length} open deal${open.length > 1 ? "s" : ""}: ` +
          open
            .slice(0, 3)
            .map((d) => `${d.title} (${[d.stage, d.value].filter(Boolean).join(", ")})`)
            .join("; ")
      : "no open deals",
  );
  if (activities.length) {
    const next = activities[0];
    parts.push(`next activity: ${next.subject} on ${next.dueDate}`);
  }
  return `${parts.join(" — ")}.`;
}

function registerContactTools(server) {
  server.tool(
    "pipedrive_get_contact",
    "Look up the customer in Pipedrive by email or phone: their contact details, organization " +
      "(name, address, website), deals with stage and value (open first, then recently won or " +
      "lost), open leads and upcoming activities, plus a summary to relay. Runs only for a " +
      "verified customer (their own record) or for staff. Staff can set include_notes to also " +
      "read the last 3 internal notes (ignored for customers: the notes are the sales team's).",
    {
      ...contactKeys,
      include_notes: z
        .boolean()
        .optional()
        .describe("Staff only: also return the 3 most recent internal notes (default false)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const keys = keysForAccess(identity, args);
      if (identity.trust === "staff") requireKey(keys, args.person_id);
      // An id is not something a customer can prove; only staff may pass one alone.
      const personId = identity.trust === "staff" ? args.person_id : undefined;

      const { person, others } = await resolvePerson({ personId, ...keys });
      if (!person) {
        throw toolError(
          "NOT_FOUND",
          "No Pipedrive contact has that email or phone. To add them, use " +
            "pipedrive_save_contact, or pipedrive_create_lead for a sales question.",
        );
      }
      assertMayAccess(identity, person);

      const [refs, organization, deals, leads, activities, notes] = await Promise.all([
        pipelineRefs(),
        person.org_id ? getOrganization(person.org_id) : null,
        listDeals(person.id, ["open", "won", "lost"]),
        listLeads(person.id),
        listOpenActivities(person.id),
        // Internal notes are the team's, never the customer's to read.
        args.include_notes && identity.trust === "staff" ? listRecentNotes(person.id) : null,
      ]);
      const shapedDeals = deals
        .map((deal) => shapeDeal(deal, refs))
        .sort((a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1))
        .slice(0, 10);
      const visibleOthers =
        identity.trust === "staff" ? others : others.filter((p) => canSee(identity, p));

      return {
        person: shapePerson(person),
        ...(organization ? { organization: shapeOrganization(organization) } : {}),
        deals: shapedDeals,
        leads: leads.slice(0, 5).map(shapeLead),
        upcomingActivities: activities,
        ...(notes ? { recentNotes: notes } : {}),
        ...(visibleOthers.length
          ? {
              otherMatches: otherMatchesOf(visibleOthers),
              next: "More than one contact has this email or phone; pass person_id to open another.",
            }
          : {}),
        summary: contactSummary(person, organization, shapedDeals, activities),
      };
    }),
  );

  server.tool(
    "pipedrive_save_contact",
    "Save the customer's contact in Pipedrive: creates the person when nobody has that email " +
      "or phone (name required; company creates or links the organization), otherwise updates " +
      "the existing one: a new name, an extra email or phone (existing ones are kept), or a new " +
      "company. Changing an existing contact works only for a verified customer (their own " +
      "record) or staff. For anyone else the details are passed to the team (as a new contact, " +
      "or as a note on the existing one) and the answer only confirms that.",
    {
      ...contactKeys,
      name: z.string().optional().describe("Full name, e.g. Ana Lima"),
      new_email: z.string().optional().describe("Another email to add to the contact"),
      new_phone: z.string().optional().describe("Another phone number to add to the contact"),
      company: z.string().optional().describe("Company / organization name, e.g. Acme Ltd"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const keys = keysAsGiven(args);
      const personId = identity.trust === "staff" ? args.person_id : undefined;
      requireKey(keys, personId);
      const name = clean(args.name);
      const newEmail = cleanEmail(args.new_email, "new_email");
      const newPhone = cleanPhone(args.new_phone, "new_phone");
      const company = clean(args.company);
      // Asked before the lookup when the keys are not the caller's own, so whether the
      // name is needed does not tell them if the contact exists.
      if (!name && !ownsKeys(identity, keys)) {
        throw toolError("BAD_INPUT", "Ask the customer's name to save their contact.", {
          details: { field: "name" },
        });
      }

      const { person, others } = await resolvePerson({ personId, ...keys });
      // Neither staff nor the verified customer with these keys: the answer must not
      // say whether someone already has this email or phone.
      const blind = !ownsKeys(identity, keys) && !(person && canSee(identity, person));

      if (!person) {
        if (!name) {
          throw toolError("BAD_INPUT", "Ask the customer's name to create their contact.", {
            details: { field: "name" },
          });
        }
        const emails = [keys.email, newEmail].filter(Boolean);
        const phones = [keys.phone, newPhone].filter(Boolean);
        const org = company ? await findOrCreateOrganization(company) : null;
        const created = await pdPost("/api/v2/persons", {
          name,
          ...(emails.length
            ? { emails: emails.map((value, i) => ({ value, primary: i === 0 })) }
            : {}),
          ...(phones.length
            ? { phones: phones.map((value, i) => ({ value, primary: i === 0 })) }
            : {}),
          ...(org ? { org_id: org.organization.id } : {}),
        });
        if (blind) return PASSED_ON;
        return {
          created: true,
          person: shapePerson(created.data),
          ...(org ? { organization: shapeOrganization(org.organization) } : {}),
          summary:
            `Added ${name} to Pipedrive` +
            (org ? ` at ${org.organization.name}${org.created ? " (new organization)" : ""}` : "") +
            ".",
        };
      }

      if (blind) {
        // An existing contact is never changed from an unverified chat: the team gets a note.
        await pdPost("/api/v1/notes", {
          content: toNoteHtml(detailsNote({ name, keys, newEmail, newPhone, company })),
          person_id: person.id,
        });
        return PASSED_ON;
      }

      const current = contactsOf(person);
      const patch = {};
      if (name && norm(name) !== norm(person.name)) patch.name = name;
      if (newEmail && !current.emails.some((e) => sameEmail(e, newEmail))) {
        patch.emails = [
          ...(person.emails || []).map(({ value, primary, label }) => ({ value, primary, label })),
          { value: newEmail, primary: current.emails.length === 0 },
        ];
      }
      if (newPhone && !current.phones.some((p) => samePhone(p, newPhone))) {
        patch.phones = [
          ...(person.phones || []).map(({ value, primary, label }) => ({ value, primary, label })),
          { value: newPhone, primary: current.phones.length === 0 },
        ];
      }
      let org = null;
      if (company) {
        org = await findOrCreateOrganization(company);
        if (org.organization.id !== person.org_id) patch.org_id = org.organization.id;
      }

      if (!Object.keys(patch).length) {
        return {
          created: false,
          updated: false,
          person: shapePerson(person),
          summary: `${person.name}'s contact already has these details; nothing changed.`,
        };
      }
      const updated = await pdPatch(`/api/v2/persons/${person.id}`, patch);
      const changed = [
        patch.name && "name",
        patch.emails && "email",
        patch.phones && "phone",
        patch.org_id && `organization (${org.organization.name})`,
      ].filter(Boolean);
      return {
        created: false,
        updated: true,
        person: shapePerson(updated.data),
        ...(others.length ? { otherMatches: otherMatchesOf(others) } : {}),
        summary: `Updated ${updated.data.name}'s ${changed.join(", ")} in Pipedrive.`,
      };
    }),
  );
}

module.exports = { registerContactTools };
