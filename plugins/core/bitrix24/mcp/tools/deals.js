/**
 * Deal tools: open (or reuse) a deal for the customer, move it along its
 * pipeline, and list the pipelines/stages a move can target.
 *
 *  - crm.item.add / update (entityTypeId 2): https://apidocs.bitrix24.com/api-reference/crm/universal/crm-item-add.html
 *  - stages via crm.status.list DEAL_STAGE[_<id>]: https://apidocs.bitrix24.com/api-reference/crm/status/crm-status-list.html
 *
 * A stage move stays inside the deal's own pipeline (Bitrix24 rejects or ignores
 * cross-pipeline stages). Closing a deal as won or lost, or reopening a closed
 * one, is left to the team unless a team member is driving the tool.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { bitrix } = require("../lib/client");
const { ok, fail, cleanId, fullName, summarizeDeal, isClosed, fold } = require("../lib/format");
const {
  ENTITY,
  getDeal,
  dealsOfContact,
  listPipelines,
  listStages,
  stageNames,
  pickByName,
} = require("../lib/crm");
const { identityOf, assertDealAccess, contactToChange } = require("../lib/access");

const EMAIL_ARG = z.string().optional().describe("Customer's email, e.g. 'ana@example.com'.");
const PHONE_ARG = z.string().optional().describe("Customer's phone, e.g. '+55 11 98765-4321'.");
const CONTACT_ID_ARG = z
  .union([z.string(), z.number()])
  .optional()
  .describe("Bitrix24 contact id (team members only).");

/** The pipeline named (or the default one). */
async function pipelineFor(wanted) {
  const pipelines = await listPipelines();
  if (wanted === undefined || String(wanted).trim() === "") {
    return (
      pipelines.find((p) => p.isDefault) ||
      pipelines.find((p) => p.id === 0) || { id: 0, name: "General", isDefault: true }
    );
  }
  return pickByName(pipelines, String(wanted), "pipeline");
}

function registerDealTools(server) {
  server.tool(
    "bitrix24_find_or_create_deal",
    "Open a deal for the customer in Bitrix24, or return the open deal they already have in " +
      "that pipeline (no duplicates). Finds the contact by the customer's email/phone; new " +
      "prospects need bitrix24_create_lead instead.",
    {
      email: EMAIL_ARG,
      phone: PHONE_ARG,
      contact_id: CONTACT_ID_ARG,
      title: z
        .string()
        .optional()
        .describe("Deal title, e.g. 'Annual plan renewal'. Reuses an open deal with a similar title."),
      pipeline: z
        .string()
        .optional()
        .describe("Pipeline name or id, e.g. 'Renewals'. Defaults to the main pipeline."),
      amount: z.number().optional().describe("Expected amount, e.g. 1500."),
      currency: z.string().optional().describe("Currency code for the amount, e.g. 'BRL'."),
      comments: z.string().optional().describe("Context for the sales team, in plain words."),
    },
    async (args, extra) => {
      try {
        const identity = identityOf(extra);
        const contact = await contactToChange(identity, args);
        const contactId = Number(contact.ID);
        const pipeline = await pipelineFor(args.pipeline);

        const { items } = await dealsOfContact(contactId, { openOnly: true });
        const inPipeline = items.filter((d) => Number(d.categoryId ?? 0) === pipeline.id && !isClosed(d));
        const title = args.title?.trim();
        const reuse = title
          ? inPipeline.find((d) => fold(d.title).includes(fold(title)) || fold(title).includes(fold(d.title)))
          : inPipeline.length === 1
            ? inPipeline[0]
            : undefined;
        if (reuse) {
          const deal = summarizeDeal(reuse, await stageNames(pipeline.id));
          return ok({
            created: false,
            deal,
            summary: `${fullName(contact) || "The customer"} already has the open deal "${deal.title}" at stage ${deal.stage}.`,
          });
        }
        if (!title && inPipeline.length > 1) {
          throw toolError(
            "BAD_INPUT",
            `The customer has ${inPipeline.length} open deals in ${pipeline.name}. Pass a title to pick one or to open a new deal.`,
            { details: { deals: inPipeline.map((d) => ({ id: Number(d.id), title: d.title })) } },
          );
        }

        const fields = {
          title: title || `${fullName(contact) || `Contact #${contactId}`}: ${pipeline.name}`,
          categoryId: pipeline.id,
          contactIds: [contactId],
        };
        if (args.amount !== undefined) {
          if (!(args.amount >= 0)) throw toolError("BAD_INPUT", "The amount must be zero or more.");
          fields.opportunity = args.amount;
          if (args.currency?.trim()) fields.currencyId = args.currency.trim().toUpperCase();
        }
        if (args.comments?.trim()) fields.comments = args.comments.trim();

        const reply = await bitrix("crm.item.add", { entityTypeId: ENTITY.DEAL, fields });
        const created = reply.result.item;
        const deal = summarizeDeal(created, await stageNames(pipeline.id));
        return ok({
          created: true,
          deal,
          summary: `Opened the deal "${deal.title}" in ${pipeline.name} (stage ${deal.stage}).`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "bitrix24_move_deal_stage",
    "Move the customer's deal to another stage of its pipeline (e.g. 'Proposal sent', " +
      "'Negotiation'). Give deal_id, or the customer's email/phone plus the deal title when " +
      "they have several. Won/lost and reopening closed deals are for the team.",
    {
      stage: z.string().describe("Target stage name or id, e.g. 'Negotiation'."),
      deal_id: z.union([z.string(), z.number()]).optional().describe("Bitrix24 deal id, if known."),
      email: EMAIL_ARG,
      phone: PHONE_ARG,
      contact_id: CONTACT_ID_ARG,
      deal_title: z.string().optional().describe("Title of the deal, to pick among several."),
    },
    async (args, extra) => {
      try {
        const identity = identityOf(extra);
        let deal;
        const dealId = cleanId(args.deal_id);
        if (dealId) {
          deal = await getDeal(dealId);
          await assertDealAccess(identity, deal);
        } else {
          const contact = await contactToChange(identity, args);
          const { items } = await dealsOfContact(Number(contact.ID), { openOnly: true });
          const title = args.deal_title?.trim();
          const matches = title ? items.filter((d) => fold(d.title).includes(fold(title))) : items;
          if (matches.length === 0) {
            throw toolError(
              "NOT_FOUND",
              title
                ? `No open deal called "${title}" for this customer. Check bitrix24_find_customer.`
                : "This customer has no open deal. Open one with bitrix24_find_or_create_deal.",
            );
          }
          if (matches.length > 1) {
            throw toolError(
              "BAD_INPUT",
              "The customer has several open deals. Ask which one and pass deal_title or deal_id.",
              { details: { deals: matches.map((d) => ({ id: Number(d.id), title: d.title })) } },
            );
          }
          deal = matches[0];
        }

        const pipelineId = Number(deal.categoryId ?? 0);
        const stages = await listStages(pipelineId);
        const names = Object.fromEntries(stages.map((s) => [s.id, s.name]));
        if (isClosed(deal) && identity.trust !== "staff") {
          throw toolError(
            "PRECONDITION",
            `The deal "${deal.title}" is already closed. Reopening it is for the team: hand off.`,
          );
        }
        const target = pickByName(stages, args.stage, "stage in this deal's pipeline");
        if (target.semantics !== "process" && identity.trust !== "staff") {
          throw toolError(
            "PRECONDITION",
            `Marking a deal as ${target.semantics === "success" ? "won" : "lost"} is for the team. ` +
              "Hand off, or add a comment with bitrix24_add_comment.",
          );
        }
        if (deal.stageId === target.id) {
          return ok({
            moved: false,
            deal: summarizeDeal(deal, names),
            summary: `The deal "${deal.title}" is already at ${target.name}.`,
          });
        }

        const reply = await bitrix("crm.item.update", {
          entityTypeId: ENTITY.DEAL,
          id: Number(deal.id),
          fields: { stageId: target.id },
        });
        const updated = summarizeDeal(reply.result?.item || { ...deal, stageId: target.id }, names);
        return ok({
          moved: true,
          deal: updated,
          summary: `Moved the deal "${deal.title}" from ${names[deal.stageId] || deal.stageId} to ${target.name}.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "bitrix24_list_pipeline_stages",
    "List the deal pipelines in Bitrix24 and the stages of each, in board order, so you can " +
      "name a stage for bitrix24_move_deal_stage. No customer data.",
    {
      pipeline: z.string().optional().describe("Only this pipeline (name or id), e.g. 'Renewals'."),
    },
    async (args) => {
      try {
        const pipelines = args.pipeline?.trim()
          ? [await pipelineFor(args.pipeline)]
          : await listPipelines();
        const out = await Promise.all(
          pipelines.map(async (p) => ({
            id: p.id,
            name: p.name,
            isDefault: p.isDefault,
            stages: (await listStages(p.id)).map((s) => ({ id: s.id, name: s.name, kind: s.semantics })),
          })),
        );
        return ok({
          pipelines: out,
          summary: out.map((p) => `${p.name}: ${p.stages.map((s) => s.name).join(" → ")}`).join("\n"),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerDealTools };
