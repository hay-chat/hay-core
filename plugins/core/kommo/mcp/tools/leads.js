/**
 * Lead tools: "which stages do we have?", "pass this sales conversation to the
 * team" and "move their lead forward".
 *
 *   kommo_list_pipelines   leads/pipelines (cached) → pipelines with their stages
 *   kommo_create_lead      contact by email/phone (or a new one) → reuse their open lead with
 *                          the same name, or POST /leads → POST /leads/notes with the summary
 *   kommo_move_lead_stage  lead (id, or the customer's open lead by name) → stage by name
 *                          in its pipeline (or another pipeline), or won / lost (142 / 143)
 *
 * Where a lead stands and what it is worth are the sales team's call: a lead a
 * customer opens starts in its pipeline's first stage without a price, and
 * moving or closing a lead is staff only.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, cleanId, matchByName, norm } = require("../lib/format");
const {
  identityOf,
  contactToRead,
  contactToAnnotate,
  canSee,
  unverified,
} = require("../lib/access");
const {
  WON_STATUS_ID,
  LOST_STATUS_ID,
  accountRefs,
  workingStages,
  shapeContact,
  createContact,
  leadIdsOf,
  getLeads,
  getLead,
  leadStatus,
  shapeLead,
  addNote,
} = require("../lib/kommo");
const { kommoPost, kommoPatch } = require("../lib/client");

const WON = new Set(["won", "win", "closed won", "ganho", "ganha", "venda ganha", "fechado"]);
const LOST = new Set(["lost", "lose", "closed lost", "perdido", "perdida", "venda perdida"]);

/** Pipeline by name, or the main one. Archived pipelines are skipped. */
function pickPipeline(refs, name) {
  const live = refs.pipelines.filter((p) => !p.isArchived);
  if (!live.length) {
    throw toolError("PRECONDITION", "This Kommo account has no pipeline to add leads to.");
  }
  if (!clean(name)) return live[0];
  const { match, candidates } = matchByName(live, name, (p) => p.name);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single pipeline matches "${name}". Pipelines: ${live.map((p) => p.name).join(", ")}.`,
    { details: { field: "pipeline", candidates: candidates.map((p) => p.name) } },
  );
}

/** Working stage of a pipeline by name, or its first working stage. */
function pickStage(pipeline, name) {
  const stages = workingStages(pipeline);
  if (!stages.length) {
    throw toolError("PRECONDITION", `The pipeline "${pipeline.name}" has no stages to use.`);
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

const STAFF_ONLY_MOVE =
  "NOT DONE. Only the sales team can move a lead to another stage or close it as won or lost. " +
  "Tell the customer the team will follow up, and record what they said with kommo_add_note.";

/** The lead to move (staff only): by id, or the contact's open lead by name (or their only one). */
async function leadToMove(identity, args) {
  const leadId = cleanId(args.lead_id, "lead_id");
  if (leadId !== undefined) return getLead(leadId);
  const { contact } = await contactToRead(identity, args);
  if (!contact) {
    throw toolError(
      "NOT_FOUND",
      "No Kommo contact has that email or phone, so there is no lead to move.",
    );
  }
  const open = (await getLeads(leadIdsOf(contact))).filter((l) => leadStatus(l) === "open");
  if (!open.length) {
    throw toolError(
      "NOT_FOUND",
      `${contact.name} has no open lead. Use kommo_create_lead to open one.`,
    );
  }
  const list = open.slice(0, 10).map((l) => ({ id: l.id, name: l.name }));
  if (!clean(args.lead)) {
    if (open.length === 1) return open[0];
    throw toolError(
      "BAD_INPUT",
      `${contact.name} has ${open.length} open leads. Ask which one, then pass its name or lead_id.`,
      { details: { leads: list } },
    );
  }
  const { match } = matchByName(open, args.lead, (l) => l.name);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No single open lead of ${contact.name} matches "${args.lead}". Ask which one, then pass its lead_id.`,
    { details: { leads: list } },
  );
}

function registerLeadTools(server) {
  server.tool(
    "kommo_list_pipelines",
    "List the Kommo sales pipelines and their stages, in order (main pipeline first; " +
      "archived pipelines left out). Use it to pick a pipeline or stage name for " +
      "kommo_create_lead or kommo_move_lead_stage. Won and lost are the closing stages of " +
      "every pipeline.",
    {},
    handle(async () => {
      const refs = await accountRefs();
      const pipelines = refs.pipelines
        .filter((p) => !p.isArchived)
        .map((p) => ({
          id: p.id,
          name: p.name,
          ...(p.isMain ? { main: true } : {}),
          stages: workingStages(p).map((s) => s.name),
        }));
      return {
        pipelines,
        closingStages: ["won", "lost"],
        summary:
          `${pipelines.length} pipeline${pipelines.length === 1 ? "" : "s"}: ` +
          pipelines.map((p) => `${p.name} (${p.stages.join(" → ")})`).join("; ") +
          ".",
      };
    }),
  );

  server.tool(
    "kommo_create_lead",
    "Hand a sales conversation to the team as a Kommo lead: links the contact with that " +
      "email or phone (or creates them), creates the lead in the given pipeline and stage " +
      "(default: the main pipeline's first stage) and attaches a note with what the customer " +
      "wants. Stage and price are taken from staff only. For staff or the verified customer, their open lead with the same name is " +
      "reused instead of a duplicate. Works for any visitor; an " +
      "existing contact is linked, never changed. Use it for pricing, a quote, a demo or " +
      "'talk to sales'.",
    {
      email: z.string().optional().describe("Customer's email (email or phone is required)"),
      phone: z.string().optional().describe("Customer's phone number with area code"),
      name: z.string().optional().describe("Customer's full name, e.g. Ana Lima"),
      title: z
        .string()
        .optional()
        .describe('Lead name, e.g. "Acme – 20 seats" (default: "<name> – chat")'),
      summary: z
        .string()
        .describe("What the customer wants, in a few sentences, for the team (saved as a note)"),
      price: z
        .number()
        .optional()
        .describe("Expected sale value in the account currency, e.g. 5000 (staff only)"),
      pipeline: z.string().optional().describe("Pipeline name (default: the main pipeline)"),
      stage: z
        .string()
        .optional()
        .describe("Stage name, staff only (default and for customers: the pipeline's first stage)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const isStaff = identity.trust === "staff";
      const price = isStaff && args.price !== undefined ? Math.round(args.price) : undefined;
      const summaryText = clean(args.summary);
      if (!summaryText) {
        throw toolError("BAD_INPUT", "Summarise what the customer wants for the sales team.", {
          details: { field: "summary" },
        });
      }
      if (args.price !== undefined && !(args.price >= 0)) {
        throw toolError("BAD_INPUT", "The price must be a positive amount.", {
          details: { field: "price" },
        });
      }

      // Resolve names before any write, so a wrong stage leaves nothing behind.
      const refs = await accountRefs();
      const pipeline = pickPipeline(refs, args.pipeline);
      const stage = pickStage(pipeline, isStaff ? args.stage : undefined);

      // Never take a contact id here: the lead is for whoever has this email or phone.
      const {
        contact: existing,
        keys,
        visible,
      } = await contactToAnnotate(identity, {
        email: args.email,
        phone: args.phone,
      });
      const name = clean(args.name);
      const title = clean(args.title) || `${name || keys.email || keys.phone} – chat`;

      let contact = existing;
      let contactCreated = false;
      if (!contact) {
        contact = await createContact({
          name: name || keys.email || keys.phone,
          email: keys.email,
          phone: keys.phone,
        });
        contactCreated = true;
      }

      // Staff, or the verified customer on this contact (also one just created
      // with their own email/phone). Anyone else gets the same answer whether or
      // not the contact or a lead already existed.
      const revealed = visible || (contactCreated && canSee(identity, contact));

      let lead = null;
      if (revealed && !contactCreated) {
        const leads = await getLeads(leadIdsOf(contact));
        lead = leads.find((l) => leadStatus(l) === "open" && norm(l.name) === norm(title)) || null;
      }
      const reused = Boolean(lead);
      if (!lead) {
        const res = await kommoPost("/api/v4/leads", [
          {
            name: title,
            pipeline_id: pipeline.id,
            status_id: stage.id,
            ...(price !== undefined ? { price } : {}),
            _embedded: { contacts: [{ id: contact.id, is_main: true }] },
          },
        ]);
        const id = res?._embedded?.leads?.[0]?.id;
        if (!id) {
          throw toolError(
            "OUTCOME_UNKNOWN",
            "Kommo did not return the new lead. Check Kommo before trying again.",
          );
        }
        lead = {
          id,
          name: title,
          pipeline_id: pipeline.id,
          status_id: stage.id,
          price,
        };
      }

      let warning;
      try {
        await addNote("leads", lead.id, revealed ? summaryText : unverified(summaryText));
      } catch (err) {
        warning = `The lead is saved but the note was not (${err.message}). Add it with kommo_add_note.`;
      }

      const shaped = shapeLead(lead, refs);
      const where = `in ${pipeline.name} → ${shaped.stage ?? stage.name}`;
      if (!revealed) {
        return {
          created: true,
          lead: { id: shaped.id, name: shaped.name },
          ...(warning ? { warning } : {}),
          summary: `Created the lead "${shaped.name}" ${where}. The team will see it in Kommo.`,
        };
      }
      return {
        created: !reused,
        lead: shaped,
        contact: shapeContact(contact),
        contactCreated,
        ...(warning ? { warning } : {}),
        summary:
          (reused
            ? `Added the request to the open lead "${shaped.name}"`
            : `Created the lead "${shaped.name}" ${where}`) +
          (contactCreated ? " with a new contact" : ` for ${contact.name}`) +
          ". The team will see it in Kommo.",
      };
    }),
  );

  server.tool(
    "kommo_move_lead_stage",
    "Move the customer's Kommo lead to another stage (stage name, matched leniently), " +
      'optionally in another pipeline, or close it as won or lost ("won" / "lost"). Finds ' +
      "the lead by lead_id, or among the customer's open leads by name (or their only open " +
      "lead). Staff only: for a customer, record what they said with kommo_add_note instead.",
    {
      email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
      phone: z.string().optional().describe("Customer's phone number with area code"),
      contact_id: z
        .union([z.number(), z.string()])
        .optional()
        .describe("Kommo contact id (staff only), when an earlier tool returned it"),
      lead_id: z.union([z.number(), z.string()]).optional().describe("Kommo lead id"),
      lead: z.string().optional().describe("Name (or part of it) of the customer's open lead"),
      stage: z.string().describe('Target stage name, e.g. "Proposal sent", or "won" / "lost"'),
      pipeline: z
        .string()
        .optional()
        .describe("Pipeline to move the lead to (default: the lead's current pipeline)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      if (identity.trust !== "staff") throw toolError("PRECONDITION", STAFF_ONLY_MOVE);
      const target = clean(args.stage);
      if (!target) {
        throw toolError("BAD_INPUT", "Say which stage to move the lead to.", {
          details: { field: "stage" },
        });
      }
      const lead = await leadToMove(identity, args);
      const status = leadStatus(lead);
      if (status !== "open") {
        throw toolError(
          "PRECONDITION",
          `The lead "${lead.name}" is already ${status}. Reopening it is for the team in Kommo.`,
        );
      }
      const refs = await accountRefs();
      const before = shapeLead(lead, refs);

      const wanted = norm(target);
      if (WON.has(wanted) || LOST.has(wanted)) {
        const closing = WON.has(wanted) ? WON_STATUS_ID : LOST_STATUS_ID;
        await kommoPatch(`/api/v4/leads/${lead.id}`, { status_id: closing });
        const after = shapeLead({ ...lead, status_id: closing }, refs);
        return {
          lead: after,
          summary: `Closed the lead "${lead.name}" as ${after.status}.`,
        };
      }

      const pipeline = clean(args.pipeline)
        ? pickPipeline(refs, args.pipeline)
        : refs.pipelineById.get(lead.pipeline_id);
      if (!pipeline) {
        throw toolError("PRECONDITION", `The pipeline of "${lead.name}" could not be read.`);
      }
      const stage = pickStage(pipeline, target);
      if (stage.id === lead.status_id && pipeline.id === lead.pipeline_id) {
        return { lead: before, summary: `The lead "${lead.name}" is already in ${stage.name}.` };
      }
      await kommoPatch(`/api/v4/leads/${lead.id}`, {
        status_id: stage.id,
        pipeline_id: pipeline.id,
      });
      return {
        lead: shapeLead({ ...lead, status_id: stage.id, pipeline_id: pipeline.id }, refs),
        summary:
          `Moved the lead "${lead.name}" from ${before.stage ?? "its stage"} to ${stage.name}` +
          (pipeline.id !== lead.pipeline_id ? ` in ${pipeline.name}` : "") +
          ".",
      };
    }),
  );
}

module.exports = { registerLeadTools };
