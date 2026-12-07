/**
 * Deal tools: "open a deal for this customer" and "move their deal forward".
 *
 *   attio_find_or_create_deal  person → their deals → reuse an open one with a
 *                              matching name, or create one (stage by name, else
 *                              the first stage; owner = default owner) + note
 *   attio_move_deal_stage      deal (id, or the customer's open deal by name)
 *                              → stage by name (won / lost understood)
 *
 * Opening a deal: staff, or the verified customer for themselves. A customer's
 * deal always starts at the first stage, and the value they name is not taken:
 * what a deal is worth and how far it has got are the sales team's call.
 * Moving a deal (stage, won, lost) is staff only.
 * Deals are a standard Attio object that a workspace admin must activate.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, matchByName, norm, phoneForWrite, splitName } = require("../lib/format");
const { identityOf, personToChange } = require("../lib/access");
const {
  idOf,
  refIds,
  personName,
  shapePerson,
  createPerson,
  dealStages,
  dealsOfPerson,
  getDeal,
  shapeDeal,
  isOpenDeal,
  stageTitle,
  defaultOwner,
} = require("../lib/attio");
const { attioPost, attioPatch } = require("../lib/client");

const STAGE_SYNONYMS = {
  won: ["won", "win", "closed won", "deal won", "ganho", "ganha", "fechado", "fechada"],
  lost: ["lost", "lose", "closed lost", "deal lost", "perdido", "perdida"],
};

const STAFF_ONLY_MOVE =
  "NOT DONE. Only the sales team can move a deal to another stage or mark it won or lost. " +
  "To pass on what the customer said (e.g. that they want to go ahead or are not buying), " +
  "use attio_add_note.";

const personArgs = {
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

/** A deal stage by (lenient) name, "won"/"lost" synonyms included; else the first stage. */
function pickStage(stages, name) {
  if (!stages.length) {
    throw toolError("PRECONDITION", "The Attio deal stage has no statuses to choose from.");
  }
  if (!clean(name)) return stages[0];
  const asked = norm(name);
  const synonym = Object.entries(STAGE_SYNONYMS).find(([, words]) => words.includes(asked))?.[0];
  const { match, candidates } = matchByName(stages, synonym || name, (s) => s.title);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single deal stage matches "${name}". Stages: ${stages.map((s) => s.title).join(", ")}.`,
    { details: { field: "stage", candidates: candidates.map((s) => s.title) } },
  );
}

const personRef = (person) => [{ target_object: "people", target_record_id: idOf(person) }];

async function noteOnDeal(dealId, title, content) {
  await attioPost("/v2/notes", {
    data: {
      parent_object: "deals",
      parent_record_id: dealId,
      title,
      format: "plaintext",
      content,
    },
  });
}

/** The deal to move (staff only): by id, or the person's open deal by name (or their only one). */
async function dealToMove(identity, args) {
  if (clean(args.deal_id)) return getDeal(clean(args.deal_id));
  const { person } = await personToChange(identity, args);
  if (!person) {
    throw toolError(
      "NOT_FOUND",
      "No Attio person has that email or phone, so there is no deal to move.",
    );
  }
  const { deals } = await dealsOfPerson(idOf(person));
  const open = deals.filter(isOpenDeal);
  const who = personName(person) || "This customer";
  if (!open.length) {
    throw toolError(
      "NOT_FOUND",
      `${who} has no open deal. Use attio_find_or_create_deal to open one.`,
    );
  }
  const list = (items) => items.slice(0, 10).map((d) => ({ id: idOf(d), name: shapeDeal(d).name }));
  if (!clean(args.deal)) {
    if (open.length === 1) return open[0];
    throw toolError(
      "BAD_INPUT",
      `${who} has ${open.length} open deals. Ask which one, then pass its name or deal_id.`,
      { details: { deals: list(open) } },
    );
  }
  const { match, candidates } = matchByName(open, args.deal, (d) => shapeDeal(d).name);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single open deal of ${who} matches "${args.deal}". Ask which one, then pass its deal_id.`,
    { details: { deals: list(candidates.length ? candidates : open) } },
  );
}

function registerDealTools(server) {
  server.tool(
    "attio_find_or_create_deal",
    "Open a deal for the customer, or reuse theirs: finds the person by email or phone " +
      "(creating them when name is given and nobody matches), reuses an open deal of theirs " +
      "whose name matches, and otherwise creates one at the given stage (default: the first " +
      "stage), owned by the default owner and linked to the person and their company, with an " +
      "optional note. For a verified customer (their own record) or staff; for a customer the " +
      "deal always starts at the first stage and value is ignored (staff set those). For an " +
      "unverified visitor's sales question use attio_add_to_list.",
    {
      ...personArgs,
      phone_country: z
        .string()
        .optional()
        .describe("ISO country of a phone typed without +country code, e.g. BR"),
      name: z
        .string()
        .optional()
        .describe("Customer's full name, needed if they are not in Attio yet"),
      deal_name: z.string().describe('Deal name, e.g. "Acme – annual plan"'),
      value: z
        .number()
        .optional()
        .describe(
          "Expected deal value, e.g. 1200, in the currency set on the deal value in Attio (staff only)",
        ),
      stage: z
        .string()
        .optional()
        .describe(
          'Stage name, e.g. "In Progress", staff only (default and for customers: the first)',
        ),
      note: z
        .string()
        .optional()
        .describe("Context for the team, e.g. what the customer asked (saved as a note)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const isStaff = identity.trust === "staff";
      const dealName = clean(args.deal_name);
      if (!dealName) {
        throw toolError("BAD_INPUT", "Give the deal a name.", { details: { field: "deal_name" } });
      }

      let { person, keys } = await personToChange(identity, args);
      if (person) {
        const { deals, dealsEnabled } = await dealsOfPerson(idOf(person));
        if (!dealsEnabled) await dealStages(); // throws the "activate Deals" precondition
        const open = deals.filter(isOpenDeal);
        const { match, candidates } = matchByName(open, dealName, (d) => shapeDeal(d).name);
        if (!match && candidates.length > 1) {
          throw toolError(
            "BAD_INPUT",
            `${personName(person) || "This customer"} has several open deals like "${dealName}". ` +
              "Ask whether one of them is meant, or give the new deal a more specific name.",
            { details: { deals: candidates.slice(0, 10).map((d) => shapeDeal(d)) } },
          );
        }
        if (match) {
          const deal = shapeDeal(match);
          return {
            created: false,
            deal,
            person: shapePerson(person),
            summary: `${personName(person) || "The customer"} already has the open deal "${deal.name}" (${deal.stage ?? "stage unknown"}); reused it.`,
          };
        }
      }

      // Everything a new deal needs is checked before the first write.
      const stage = pickStage(await dealStages(), isStaff ? args.stage : undefined);
      const owner = await defaultOwner();
      if (!owner) {
        throw toolError(
          "PRECONDITION",
          "Attio needs an owner for new deals and none is known. The merchant should set " +
            "Default owner in the Attio plugin settings.",
        );
      }

      let personCreated = false;
      if (!person) {
        const name = clean(args.name);
        if (!name) {
          throw toolError(
            "BAD_INPUT",
            "This customer is not in Attio yet. Ask their name to create them with the deal.",
            { details: { field: "name" } },
          );
        }
        person = await createPerson({
          name: splitName(name),
          email: keys.email,
          phone: phoneForWrite(keys.phone, args.phone_country),
        });
        personCreated = true;
      }

      const companyId = refIds(person, "company")[0];
      const created = await attioPost("/v2/objects/deals/records", {
        data: {
          values: {
            name: dealName,
            stage: stage.title,
            owner: [owner],
            ...(isStaff && args.value !== undefined ? { value: args.value } : {}),
            associated_people: personRef(person),
            ...(companyId
              ? {
                  associated_company: [{ target_object: "companies", target_record_id: companyId }],
                }
              : {}),
          },
        },
      });
      const deal = shapeDeal(created.data);

      let warning;
      if (clean(args.note)) {
        try {
          await noteOnDeal(idOf(created.data), `Chat: ${dealName}`, clean(args.note));
        } catch (err) {
          warning = `The deal was created but the note was not saved (${err.message}). Add it with attio_add_note.`;
        }
      }
      return {
        created: true,
        personCreated,
        deal,
        person: shapePerson(person),
        ...(warning ? { warning } : {}),
        summary:
          `Opened the deal "${deal.name ?? dealName}" for ${personName(person) || "the customer"} at ${stage.title}` +
          (deal.value ? ` (${deal.value})` : "") +
          ".",
      };
    }),
  );

  server.tool(
    "attio_move_deal_stage",
    'Move the customer\'s deal to another stage (stage name, matched leniently; "won" and ' +
      '"lost" pick the won / lost stage). Finds the deal by deal_id, or among the customer\'s ' +
      "open deals by name (or their only open deal). Staff only: for a customer, record what " +
      "they said with attio_add_note instead.",
    {
      ...personArgs,
      deal_id: z.string().optional().describe("Attio deal record id"),
      deal: z.string().optional().describe("Name (or part of it) of the customer's open deal"),
      stage: z.string().describe('Target stage name, e.g. "In Progress", or "won" / "lost"'),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      if (identity.trust !== "staff") throw toolError("PRECONDITION", STAFF_ONLY_MOVE);
      if (!clean(args.stage)) {
        throw toolError("BAD_INPUT", "Say which stage to move the deal to.", {
          details: { field: "stage" },
        });
      }
      const deal = await dealToMove(identity, args);
      const before = shapeDeal(deal);
      if (!isOpenDeal(deal)) {
        throw toolError(
          "PRECONDITION",
          `The deal "${before.name}" is already ${before.stage}. Reopening it is for the team in Attio.`,
        );
      }
      const stage = pickStage(await dealStages(), args.stage);
      if (stage.title === stageTitle(deal)) {
        return { deal: before, summary: `The deal "${before.name}" is already at ${stage.title}.` };
      }
      const updated = await attioPatch(`/v2/objects/deals/records/${idOf(deal)}`, {
        data: { values: { stage: stage.title } },
      });
      return {
        deal: shapeDeal(updated.data),
        summary: `Moved the deal "${before.name}" from ${before.stage ?? "its stage"} to ${stage.title}.`,
      };
    }),
  );
}

module.exports = { registerDealTools };
