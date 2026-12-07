/**
 * Lead tool: "pass this sales question to the team".
 *
 *   pipedrive_create_lead  person by email/phone (or a new one, with organization)
 *                          → reuse their open lead with the same title, or POST /leads
 *                          → POST /notes on the lead with the chat summary
 *
 * Anyone may use it: it only adds records. An existing contact is linked, never
 * changed. For a "blind" caller (neither staff nor the verified customer with
 * that email or phone, lib/access.js) the answer is the same whether a contact
 * or lead already existed or not, never shows a stored lead title, and the note
 * is labelled as unverified chat input.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, norm, toNoteHtml, parseDate } = require("../lib/format");
const { identityOf, personToAnnotate, labelUnverified } = require("../lib/access");
const {
  shapePerson,
  shapeOrganization,
  findOrCreateOrganization,
  listLeads,
  shapeLead,
} = require("../lib/pipedrive");
const { pdPost } = require("../lib/client");

function registerLeadTools(server) {
  server.tool(
    "pipedrive_create_lead",
    "Turn a sales question from the chat into a Pipedrive lead for the sales team: links the " +
      "contact with that email or phone (or creates them, with their company), creates the lead " +
      "(or reuses their open lead with the same title) and attaches a note with what the " +
      "customer asked. Works for any visitor; an existing contact is linked, never changed. " +
      "Unless the visitor is verified, the answer only confirms the request was passed on. " +
      "Use it when someone wants pricing, a demo, a quote or to talk to sales.",
    {
      email: z.string().optional().describe("Visitor's email address (email or phone is required)"),
      phone: z.string().optional().describe("Visitor's phone number with area code"),
      name: z.string().optional().describe("Visitor's full name"),
      company: z.string().optional().describe("Visitor's company, e.g. Acme Ltd"),
      title: z
        .string()
        .optional()
        .describe(
          'Lead title, e.g. "Acme – 20 seats" (default: "<company or name> – chat inquiry")',
        ),
      summary: z
        .string()
        .describe(
          "What the visitor wants, in a few sentences, for the sales team (saved as a note)",
        ),
      value: z.number().optional().describe("Potential value, e.g. 5000 (needs currency)"),
      currency: z.string().optional().describe("3-letter currency code for value, e.g. EUR"),
      expected_close_date: z
        .string()
        .optional()
        .describe("When they expect to decide, e.g. 2027-02-15"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const summaryText = clean(args.summary);
      if (!summaryText) {
        throw toolError("BAD_INPUT", "Summarise what the visitor wants for the sales team.", {
          details: { field: "summary" },
        });
      }
      const currency = clean(args.currency)?.toUpperCase();
      if (args.value !== undefined && !currency) {
        throw toolError(
          "BAD_INPUT",
          "A lead value needs its currency (e.g. EUR). Pass currency too.",
          {
            details: { field: "currency" },
          },
        );
      }
      if (currency && !/^[A-Z]{3}$/.test(currency)) {
        throw toolError(
          "BAD_INPUT",
          `"${args.currency}" is not a currency code such as EUR or USD.`,
          {
            details: { field: "currency" },
          },
        );
      }
      let closeDate;
      if (clean(args.expected_close_date)) {
        closeDate = parseDate(args.expected_close_date, new Date().toISOString().slice(0, 10));
        if (!closeDate) {
          throw toolError("BAD_INPUT", `Could not read "${args.expected_close_date}" as a date.`, {
            details: { field: "expected_close_date" },
          });
        }
      }

      const name = clean(args.name);
      const company = clean(args.company);
      // Never take a person id here: the lead is for whoever has this email or phone.
      const {
        person: existing,
        keys,
        visible,
        blind,
      } = await personToAnnotate(identity, {
        email: args.email,
        phone: args.phone,
      });

      let person = existing;
      let organization = null;
      let personCreated = false;
      if (!person) {
        if (company) organization = (await findOrCreateOrganization(company)).organization;
        const created = await pdPost("/api/v2/persons", {
          name: name || keys.email || keys.phone,
          ...(keys.email ? { emails: [{ value: keys.email, primary: true }] } : {}),
          ...(keys.phone ? { phones: [{ value: keys.phone, primary: true }] } : {}),
          ...(organization ? { org_id: organization.id } : {}),
        });
        person = created.data;
        personCreated = true;
      }
      const orgId = organization?.id ?? person.org_id;
      const title =
        clean(args.title) || `${company || name || keys.email || keys.phone} – chat inquiry`;

      const openLeads = await listLeads(person.id);
      const sameTitle = openLeads.find((lead) => norm(lead.title) === norm(title));
      let lead = sameTitle;
      if (!lead) {
        const created = await pdPost("/api/v1/leads", {
          title,
          person_id: person.id,
          ...(orgId ? { organization_id: orgId } : {}),
          ...(args.value !== undefined ? { value: { amount: args.value, currency } } : {}),
          ...(closeDate ? { expected_close_date: closeDate } : {}),
        });
        lead = created.data;
      }

      let warning;
      try {
        await pdPost("/api/v1/notes", {
          content: toNoteHtml(blind ? labelUnverified(summaryText) : summaryText),
          lead_id: lead.id,
        });
      } catch (err) {
        warning =
          `The lead is saved but the note was not (${err.message}). ` +
          "Add the summary with pipedrive_add_note.";
      }

      if (blind) {
        // One answer whether or not the contact or lead existed: nothing stored is echoed.
        return {
          leadId: lead.id,
          title,
          ...(warning ? { warning } : {}),
          summary: `Passed the request to the sales team as the lead "${title}" in Pipedrive Leads.`,
        };
      }
      return {
        created: !sameTitle,
        lead: shapeLead(lead),
        person: shapePerson(person),
        ...(organization ? { organization: shapeOrganization(organization) } : {}),
        personCreated,
        ...(warning ? { warning } : {}),
        summary:
          (sameTitle
            ? `Added the request to the open lead "${lead.title}"`
            : `Created the lead "${lead.title}"`) +
          (personCreated ? " with a new contact" : " for the existing contact") +
          ". The sales team will see it in Pipedrive Leads.",
      };
    }),
  );
}

module.exports = { registerLeadTools };
