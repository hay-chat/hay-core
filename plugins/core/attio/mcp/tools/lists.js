/**
 * Lead capture: "pass this sales question to the team".
 *
 *   attio_add_to_list  list by name (default: the configured lead list)
 *                      → person by email/phone, or a new one
 *                      → (a company list: the person's company)
 *                      → assert the list entry by parent record, at a stage
 *                      → note on the person with what the visitor asked
 *
 * Anyone may use it: it only adds records. An existing person is linked, never
 * changed, an existing entry keeps its stage unless the caller is staff or that
 * verified customer, and the answer reveals nothing about an existing person to
 * anyone else.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  handle,
  clean,
  cleanDomain,
  matchByName,
  phoneForWrite,
  splitName,
} = require("../lib/format");
const { identityOf, personToAnnotate } = require("../lib/access");
const {
  idOf,
  refIds,
  personName,
  shapePerson,
  createPerson,
  findOrCreateCompany,
  isFreeMailDomain,
  allLists,
  findList,
  listId,
  listStages,
  entriesOf,
} = require("../lib/attio");
const { attioPost, attioPut } = require("../lib/client");

async function listToUse(asked) {
  const name = clean(asked) || clean(process.env.ATTIO_LEAD_LIST);
  if (name) return findList(name);
  const lists = await allLists();
  throw toolError(
    "BAD_INPUT",
    "Say which Attio list the lead goes to (no default lead list is set). Lists: " +
      `${lists.map((l) => l.name).join(", ") || "none"}.`,
    { details: { field: "list" } },
  );
}

function pickListStage(stages, list, name) {
  if (!clean(name)) return null;
  if (!stages) {
    throw toolError("BAD_INPUT", `The list "${list.name}" has no stages. Leave stage out.`, {
      details: { field: "stage" },
    });
  }
  const { match, candidates } = matchByName(stages.statuses, name, (s) => s.title);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single stage of "${list.name}" matches "${name}". Stages: ` +
      `${stages.statuses.map((s) => s.title).join(", ")}.`,
    { details: { field: "stage", candidates: candidates.map((s) => s.title) } },
  );
}

function registerListTools(server) {
  server.tool(
    "attio_add_to_list",
    "Capture a lead from the chat: adds the visitor to an Attio list (a sales pipeline such as " +
      '"Inbound leads"; default: the list set in the plugin settings), optionally at a stage, ' +
      "and saves a note with what they asked. Finds the person by email or phone or creates " +
      "them (with their name); for a list of companies, their company is added (company_domain " +
      "when it is new). Works for any visitor; an existing person is linked, never changed. " +
      "Use it when someone wants pricing, a demo, a quote or to talk to sales.",
    {
      email: z.string().optional().describe("Visitor's email address (email or phone is required)"),
      phone: z
        .string()
        .optional()
        .describe("Visitor's phone number with country code, e.g. +55 11 98765-4321"),
      phone_country: z
        .string()
        .optional()
        .describe("ISO country of a phone typed without +country code, e.g. BR"),
      name: z.string().optional().describe("Visitor's full name"),
      company_domain: z
        .string()
        .optional()
        .describe("Visitor's company website, e.g. acme.com (for lists of companies)"),
      list: z
        .string()
        .optional()
        .describe('List name, e.g. "Inbound leads" (default: the configured lead list)'),
      stage: z.string().optional().describe('Stage in the list, e.g. "New" (default: none)'),
      summary: z
        .string()
        .describe("What the visitor wants, in a few sentences, for the team (saved as a note)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const summaryText = clean(args.summary);
      if (!summaryText) {
        throw toolError("BAD_INPUT", "Summarise what the visitor wants for the team.", {
          details: { field: "summary" },
        });
      }
      const domain = cleanDomain(args.company_domain, "company_domain");
      if (domain && isFreeMailDomain(domain)) {
        throw toolError(
          "BAD_INPUT",
          `${domain} is an email provider, not a company. Ask for the company's website.`,
          { details: { field: "company_domain" } },
        );
      }

      // Everything is resolved and checked before the first write.
      const list = await listToUse(args.list);
      const parents = Array.isArray(list.parent_object) ? list.parent_object : [list.parent_object];
      const parentObject = parents.includes("people")
        ? "people"
        : parents.includes("companies")
          ? "companies"
          : null;
      if (!parentObject) {
        throw toolError(
          "PRECONDITION",
          `The list "${list.name}" holds ${parents.join(", ")}, not people or companies. Pick a ` +
            "list of people or companies.",
        );
      }
      const stages = clean(args.stage) ? await listStages(list) : null;
      const stage = pickListStage(stages, list, args.stage);

      const {
        person: existing,
        keys,
        visible,
      } = await personToAnnotate(identity, {
        email: args.email,
        phone: args.phone,
      });
      const companyOnFile = existing ? refIds(existing, "company")[0] : undefined;
      if (parentObject === "companies" && !companyOnFile && !domain) {
        throw toolError(
          "BAD_INPUT",
          `The list "${list.name}" holds companies. Ask for the visitor's company website and ` +
            "pass company_domain.",
          { details: { field: "company_domain" } },
        );
      }
      let person = existing;
      let personCreated = false;
      if (!person) {
        person = await createPerson({
          name: splitName(args.name),
          email: keys.email,
          phone: phoneForWrite(keys.phone, args.phone_country),
        });
        personCreated = true;
      }
      const mayChange = personCreated || visible;

      let parentId = idOf(person);
      if (parentObject === "companies") {
        parentId =
          refIds(person, "company")[0] || idOf((await findOrCreateCompany(domain)).company);
      }

      const already = (await entriesOf(parentObject, parentId)).some(
        (entry) => entry.list_id === listId(list),
      );
      let entryChanged = false;
      if (!already || (mayChange && stage)) {
        await attioPut(`/v2/lists/${listId(list)}/entries`, {
          data: {
            parent_record_id: parentId,
            parent_object: parentObject,
            entry_values: stage ? { [stages.slug]: stage.title } : {},
          },
        });
        entryChanged = true;
      }

      let warning;
      try {
        await attioPost("/v2/notes", {
          data: {
            parent_object: "people",
            parent_record_id: idOf(person),
            title: `Chat lead: ${list.name}`,
            format: "plaintext",
            content: summaryText,
          },
        });
      } catch (err) {
        warning = `The lead is on the list but the note was not saved (${err.message}). Add the summary with attio_add_note.`;
      }

      if (!mayChange) {
        // Say nothing about the existing person, not even whether they were on the list.
        return {
          list: list.name,
          person: { existing: true, note: "Linked to an existing person (details not shown)." },
          personCreated: false,
          ...(warning ? { warning } : {}),
          summary: `Passed the request to the team on "${list.name}" in Attio.`,
        };
      }
      const who = personName(person) || keys.email || keys.phone;
      return {
        list: list.name,
        added: !already,
        ...(stage && entryChanged ? { stage: stage.title } : {}),
        person: shapePerson(person),
        personCreated,
        ...(warning ? { warning } : {}),
        summary: already
          ? `${who} was already on "${list.name}"` +
            (entryChanged ? `; moved to ${stage.title}` : "") +
            "; added the request as a note."
          : `Added ${who} to "${list.name}"${stage ? ` at ${stage.title}` : ""}` +
            (personCreated ? " as a new person" : "") +
            ". The team will see the request in Attio.",
      };
    }),
  );
}

module.exports = { registerListTools };
