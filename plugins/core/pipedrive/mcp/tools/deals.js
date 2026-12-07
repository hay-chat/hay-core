/**
 * Deal tools: "open a deal for this customer" and "move their deal forward".
 *
 *   pipedrive_find_or_create_deal  person → open deals → reuse a matching one, or
 *                                  create (default pipeline / first stage) + note
 *   pipedrive_move_deal_stage      deal (id, or the customer's open deal by title)
 *                                  → stage by name in its pipeline, or won / lost
 *
 * Opening a deal: staff, or the verified customer for themselves. A customer's
 * deal always starts in its pipeline's first stage, and the value they name is
 * not taken: what a deal is worth and how far it has got are the sales team's
 * call. Moving a deal (stage, won, lost) is staff only.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, matchByName, norm, toNoteHtml, parseDate } = require("../lib/format");
const { identityOf, personToChange } = require("../lib/access");
const { shapePerson, pipelineRefs, listDeals, getDeal, shapeDeal } = require("../lib/pipedrive");
const { pdPost, pdPatch } = require("../lib/client");

const WON = new Set([
  "won",
  "win",
  "closed won",
  "deal won",
  "ganho",
  "ganha",
  "fechado",
  "fechada",
]);
const LOST = new Set(["lost", "lose", "closed lost", "deal lost", "perdido", "perdida"]);

const STAFF_ONLY_MOVE =
  "NOT DONE. Only the sales team can move a deal to another stage or mark it won or lost. " +
  "To pass on what the customer said (e.g. that they want to go ahead or are not buying), " +
  "use pipedrive_add_note.";

const personArgs = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z.string().optional().describe("Customer's phone number with area code, any format"),
  person_id: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Pipedrive person id (staff only), when an earlier tool returned it"),
};

/** Pipeline by name, or the default one (lowest order). */
function pickPipeline(refs, name) {
  if (!refs.pipelines.length) {
    throw toolError("PRECONDITION", "This Pipedrive account has no pipeline to add deals to.");
  }
  if (!clean(name)) return refs.pipelines[0];
  const { match, candidates } = matchByName(refs.pipelines, name, (p) => p.name);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single pipeline matches "${name}". Pipelines: ${refs.pipelines.map((p) => p.name).join(", ")}.`,
    { details: { field: "pipeline", candidates: candidates.map((p) => p.name) } },
  );
}

/** Stage of a pipeline by name, or its first stage. */
function pickStage(refs, pipeline, name) {
  const stages = refs.stages.filter((s) => s.pipeline_id === pipeline.id);
  if (!stages.length) {
    throw toolError("PRECONDITION", `The pipeline "${pipeline.name}" has no stages.`);
  }
  if (!clean(name)) return stages[0];
  const { match, candidates } = matchByName(stages, name, (s) => s.name);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single stage of "${pipeline.name}" matches "${name}". Stages: ` +
      `${stages.map((s) => s.name).join(", ")}.`,
    { details: { field: "stage", candidates: candidates.map((s) => s.name) } },
  );
}

/** The deal to move (staff only): by id, or the person's open deal by title (or their only one). */
async function dealToMove(identity, args) {
  if (args.deal_id !== undefined && args.deal_id !== "") return getDeal(args.deal_id);
  const { person } = await personToChange(identity, args);
  if (!person) {
    throw toolError(
      "NOT_FOUND",
      "No Pipedrive contact has that email or phone, so there is no deal to move.",
    );
  }
  const deals = await listDeals(person.id, ["open"]);
  if (!deals.length) {
    throw toolError(
      "NOT_FOUND",
      `${person.name} has no open deal. Use pipedrive_find_or_create_deal to open one.`,
    );
  }
  if (!clean(args.deal)) {
    if (deals.length === 1) return deals[0];
    throw toolError(
      "BAD_INPUT",
      `${person.name} has ${deals.length} open deals. Ask which one, then pass its title or deal_id.`,
      { details: { deals: deals.slice(0, 10).map((d) => ({ id: d.id, title: d.title })) } },
    );
  }
  const { match, candidates } = matchByName(deals, args.deal, (d) => d.title);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single open deal of ${person.name} matches "${args.deal}". Ask which one, then pass its deal_id.`,
    {
      details: {
        deals: (candidates.length ? candidates : deals)
          .slice(0, 10)
          .map((d) => ({ id: d.id, title: d.title })),
      },
    },
  );
}

function registerDealTools(server) {
  server.tool(
    "pipedrive_find_or_create_deal",
    "Open a deal for the customer, or reuse theirs: looks up the contact by email or phone " +
      "(creating them when name is given and nobody matches), reuses an open deal whose title " +
      "matches, and otherwise creates one in the given pipeline and stage (default: the main " +
      "pipeline's first stage), with an optional note. For a verified customer (their own " +
      "record) or staff; for a customer the deal always starts in the first stage and value is " +
      "ignored (staff set those). For an unverified visitor's sales question use " +
      "pipedrive_create_lead.",
    {
      ...personArgs,
      name: z
        .string()
        .optional()
        .describe("Customer's full name, needed if they are not in Pipedrive yet"),
      title: z.string().describe('Deal title, e.g. "Acme – annual plan"'),
      value: z.number().optional().describe("Expected deal value, e.g. 1200 (staff only)"),
      currency: z
        .string()
        .optional()
        .describe("3-letter currency code, e.g. EUR (default: the account's)"),
      pipeline: z.string().optional().describe("Pipeline name (default: the main pipeline)"),
      stage: z
        .string()
        .optional()
        .describe("Stage name, staff only (default and for customers: the pipeline's first stage)"),
      expected_close_date: z.string().optional().describe("Expected close date, e.g. 2027-01-31"),
      note: z
        .string()
        .optional()
        .describe("Context for the sales team, e.g. what the customer asked"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const isStaff = identity.trust === "staff";
      const title = clean(args.title);
      if (!title)
        throw toolError("BAD_INPUT", "Give the deal a title.", { details: { field: "title" } });
      const currency = clean(args.currency)?.toUpperCase();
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

      let { person, keys } = await personToChange(identity, args);
      let personCreated = false;
      if (person) {
        const deals = await listDeals(person.id, ["open"]);
        const { match, candidates } = matchByName(deals, title, (d) => d.title);
        if (!match && candidates.length > 1) {
          throw toolError(
            "BAD_INPUT",
            `${person.name} has several open deals like "${title}". Ask whether one of them is ` +
              "meant, or give the new deal a more specific title.",
            {
              details: {
                deals: candidates.slice(0, 10).map((d) => ({ id: d.id, title: d.title })),
              },
            },
          );
        }
        if (match) {
          const refs = await pipelineRefs();
          const deal = shapeDeal(match, refs);
          return {
            created: false,
            deal,
            person: shapePerson(person),
            summary: `${person.name} already has the open deal "${deal.title}" (${deal.stage ?? "stage unknown"}); reused it.`,
          };
        }
      } else {
        const name = clean(args.name);
        if (!name) {
          throw toolError(
            "BAD_INPUT",
            "This customer is not in Pipedrive yet. Ask their name to create the contact with the deal.",
            { details: { field: "name" } },
          );
        }
        const created = await pdPost("/api/v2/persons", {
          name,
          ...(keys.email ? { emails: [{ value: keys.email, primary: true }] } : {}),
          ...(keys.phone ? { phones: [{ value: keys.phone, primary: true }] } : {}),
        });
        person = created.data;
        personCreated = true;
      }

      const refs = await pipelineRefs();
      const pipeline = pickPipeline(refs, args.pipeline);
      const stage = pickStage(refs, pipeline, isStaff ? args.stage : undefined);
      const created = await pdPost("/api/v2/deals", {
        title,
        person_id: person.id,
        ...(person.org_id ? { org_id: person.org_id } : {}),
        pipeline_id: pipeline.id,
        stage_id: stage.id,
        ...(isStaff && args.value !== undefined ? { value: args.value } : {}),
        ...(isStaff && currency ? { currency } : {}),
        ...(closeDate ? { expected_close_date: closeDate } : {}),
      });
      const deal = shapeDeal(created.data, refs);

      let warning;
      if (clean(args.note)) {
        try {
          await pdPost("/api/v1/notes", {
            content: toNoteHtml(args.note),
            deal_id: created.data.id,
          });
        } catch (err) {
          warning = `The deal was created but the note was not saved (${err.message}). Add it with pipedrive_add_note.`;
        }
      }
      return {
        created: true,
        personCreated,
        deal,
        person: shapePerson(person),
        ...(warning ? { warning } : {}),
        summary:
          `Opened the deal "${deal.title}" for ${person.name} in ${pipeline.name} → ${stage.name}` +
          (deal.value ? ` (${deal.value})` : "") +
          ".",
      };
    }),
  );

  server.tool(
    "pipedrive_move_deal_stage",
    "Move the customer's deal to another stage of its pipeline (stage name, matched leniently), " +
      'or mark it won or lost ("won" / "lost", with an optional lost_reason). Finds the deal by ' +
      "deal_id, or among the customer's open deals by title (or their only open deal). Staff " +
      "only: for a customer, record what they said with pipedrive_add_note instead.",
    {
      ...personArgs,
      deal_id: z.union([z.number(), z.string()]).optional().describe("Pipedrive deal id"),
      deal: z.string().optional().describe("Title (or part of it) of the customer's open deal"),
      stage: z.string().describe('Target stage name, e.g. "Proposal made", or "won" / "lost"'),
      lost_reason: z.string().optional().describe("Why the deal was lost (only with stage lost)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      if (identity.trust !== "staff") throw toolError("PRECONDITION", STAFF_ONLY_MOVE);
      const target = clean(args.stage);
      if (!target)
        throw toolError("BAD_INPUT", "Say which stage to move the deal to.", {
          details: { field: "stage" },
        });
      const deal = await dealToMove(identity, args);
      const refs = await pipelineRefs();
      const before = shapeDeal(deal, refs);

      if (deal.status !== "open") {
        throw toolError(
          "PRECONDITION",
          `The deal "${deal.title}" is already ${deal.status}. Reopening it is for the team in Pipedrive.`,
        );
      }

      const wanted = norm(target);
      if (WON.has(wanted) || LOST.has(wanted)) {
        const status = WON.has(wanted) ? "won" : "lost";
        const lostReason = status === "lost" ? clean(args.lost_reason) : undefined;
        const updated = await pdPatch(`/api/v2/deals/${deal.id}`, {
          status,
          ...(lostReason ? { lost_reason: lostReason } : {}),
        });
        return {
          deal: shapeDeal(updated.data, refs),
          summary: `Marked the deal "${deal.title}" as ${status}${lostReason ? ` (${lostReason})` : ""}.`,
        };
      }

      const pipeline = refs.pipelineById.get(deal.pipeline_id);
      if (!pipeline)
        throw toolError("PRECONDITION", `The pipeline of "${deal.title}" could not be read.`);
      const stage = pickStage(refs, pipeline, target);
      if (stage.id === deal.stage_id) {
        return { deal: before, summary: `The deal "${deal.title}" is already in ${stage.name}.` };
      }
      const updated = await pdPatch(`/api/v2/deals/${deal.id}`, { stage_id: stage.id });
      return {
        deal: shapeDeal(updated.data, refs),
        summary: `Moved the deal "${deal.title}" from ${before.stage ?? "its stage"} to ${stage.name}.`,
      };
    }),
  );
}

module.exports = { registerDealTools };
