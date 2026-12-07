/**
 * Deal tools: "open an opportunity for this customer" and "move it along".
 *
 *   zoho_crm_find_or_create_deal  resolve the contact → their deals (reuse an
 *                                 open one with that name) → stage picklist →
 *                                 POST /Deals linked to the contact and account
 *   zoho_crm_update_deal_stage    resolve the contact → their deals → stage
 *                                 picklist → PUT /Deals/{id} { Stage }
 *
 * Opening a deal: staff, or the verified customer on the contact. A customer's
 * deal starts in the first stage and the amount they name is not taken: what a
 * deal is worth and how far it has got are the sales team's call. Moving a deal
 * is staff only. Deals hang off Contacts: a customer who is still a Lead is
 * converted by the team first.
 *
 * Env: ZOHO_CRM_DEFAULT_PIPELINE  optional pipeline for new deals (orgs with pipelines)
 *
 * @see https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, norm, readDate, compact } = require("../lib/format");
const { identityOf, customerToChange } = require("../lib/access");
const {
  fullName,
  listDeals,
  pickDeal,
  shapeDeal,
  dealStages,
  matchStage,
  isClosedStage,
  orgTimeZone,
} = require("../lib/zoho");
const { zohoPost, zohoPut, ZohoApiError } = require("../lib/client");

const DEFAULT_CLOSING_DAYS = 30;

const STAFF_ONLY_MOVE =
  "NOT DONE. Only the sales team can move a deal to another stage or close it. To pass on what " +
  "the customer said (e.g. that they accept the proposal or are not buying), use " +
  "zoho_crm_add_note.";

const customerKeys = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z.string().optional().describe("Customer's phone number with area code"),
  record_id: z
    .string()
    .optional()
    .describe("Zoho CRM Contact id, when an earlier tool returned it (staff only)"),
};

const candidatesOf = (deals) => deals.slice(0, 8).map(shapeDeal);

/** The contact a deal change is for, or a refusal that says what to do instead. */
async function contactFor(identity, args) {
  const { record, module } = await customerToChange(identity, args);
  if (!record) {
    throw toolError(
      "NOT_FOUND",
      "No Zoho CRM contact has that email or phone. For a new customer with a sales question, " +
        "use zoho_crm_create_lead.",
    );
  }
  if (module !== "Contacts") {
    throw toolError(
      "PRECONDITION",
      `${fullName(record)} is still a lead in Zoho CRM, and deals belong to contacts. Record the ` +
        "request with zoho_crm_add_note; the sales team converts the lead and opens the deal.",
    );
  }
  return record;
}

/** A stage from what the agent said, or the candidates to ask about. */
async function stageFor(query) {
  const stages = await dealStages();
  if (!stages.length) {
    throw toolError(
      "PRECONDITION",
      "Could not read the deal stages from Zoho CRM. Hand off to the team.",
    );
  }
  if (!clean(query)) {
    const first = stages.find((s) => !isClosedStage(s.name)) ?? stages[0];
    return first;
  }
  const { match, candidates } = matchStage(stages, query);
  if (!match) {
    throw toolError(
      "BAD_INPUT",
      candidates.length
        ? `"${query}" matches more than one stage: ${candidates.map((s) => s.name).join(", ")}. ` +
            "Pick one."
        : `"${query}" is not a deal stage. Stages: ${stages.map((s) => s.name).join(", ")}.`,
      {
        details: {
          field: "stage",
          stages: (candidates.length ? candidates : stages).map((s) => s.name),
        },
      },
    );
  }
  return match;
}

/** A clear message when the org has pipelines and none was given. */
function pipelineRefusal(err) {
  if (
    err instanceof ZohoApiError &&
    (err.zohoCode === "MANDATORY_NOT_FOUND" || err.zohoCode === "INVALID_DATA") &&
    err.zohoDetails?.api_name === "Pipeline"
  ) {
    return toolError(
      "PRECONDITION",
      "This Zoho CRM account uses pipelines, and the deal needs one. Pass pipeline (its name in " +
        "Zoho), or ask the merchant to set the default pipeline in the plugin settings.",
      { details: { field: "pipeline" } },
    );
  }
  return err;
}

function registerDealTools(server) {
  server.tool(
    "zoho_crm_find_or_create_deal",
    "Open a sales opportunity (deal) for the customer in Zoho CRM, or find the one they already " +
      "have: reuses their open deal with the same name, otherwise creates it linked to their " +
      "contact and company, in the stage you name (default: the first stage). Works only for a " +
      "verified customer (their own contact) or staff, and only for contacts (not leads); for " +
      "a customer the deal always starts in the first stage and amount is ignored (staff set " +
      "those).",
    {
      ...customerKeys,
      deal_name: z
        .string()
        .optional()
        .describe('Deal name, e.g. "Acme – 20 seats" (default: "<company or name> – chat")'),
      stage: z
        .string()
        .optional()
        .describe('Stage name, e.g. "Qualification", staff only (default: the first stage)'),
      amount: z
        .number()
        .optional()
        .describe("Expected value in the CRM's currency, e.g. 5000 (staff only)"),
      closing_date: z
        .string()
        .optional()
        .describe(
          'Expected closing date: YYYY-MM-DD, DD/MM/YYYY or "in 2 weeks" (default: in 30 days)',
        ),
      pipeline: z
        .string()
        .optional()
        .describe("Pipeline name, only for accounts that use several pipelines"),
      description: z.string().optional().describe("What the customer wants, for the sales team"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const isStaff = identity.trust === "staff";
      const contact = await contactFor(identity, args);
      const company = contact.Account_Name?.name;
      const dealName = clean(args.deal_name) || `${company || fullName(contact)} – chat`;

      const deals = await listDeals(contact.id);
      const existing = deals.find(
        (d) => !isClosedStage(d.Stage) && norm(d.Deal_Name) === norm(dealName),
      );
      if (existing) {
        return {
          created: false,
          deal: shapeDeal(existing),
          summary: `${fullName(contact)} already has the open deal "${existing.Deal_Name}" (stage ${existing.Stage}).`,
          next: "To move it along, use zoho_crm_update_deal_stage.",
        };
      }

      const [stage, timeZone] = await Promise.all([
        stageFor(isStaff ? args.stage : undefined),
        orgTimeZone(),
      ]);
      const closingDate = readDate(args.closing_date, {
        field: "closing_date",
        timeZone,
        fallback: `in ${DEFAULT_CLOSING_DAYS} days`,
      });
      const pipeline = clean(args.pipeline) || clean(process.env.ZOHO_CRM_DEFAULT_PIPELINE);
      const deal = compact({
        Deal_Name: dealName,
        Stage: stage.value,
        Closing_Date: closingDate,
        Amount: isStaff ? args.amount : undefined,
        Pipeline: pipeline,
        Contact_Name: { id: contact.id },
        Account_Name: contact.Account_Name?.id ? { id: contact.Account_Name.id } : undefined,
        Description: clean(args.description),
      });

      let created;
      try {
        created = await zohoPost("/Deals", deal);
      } catch (err) {
        throw pipelineRefusal(err);
      }
      return {
        created: true,
        deal: shapeDeal({
          ...deal,
          id: created.id,
          Stage: stage.name,
          Account_Name: contact.Account_Name,
        }),
        summary:
          `Opened the deal "${dealName}" for ${fullName(contact)} in stage ${stage.name}, ` +
          `expected to close by ${closingDate}.`,
      };
    }),
  );

  server.tool(
    "zoho_crm_update_deal_stage",
    "Move one of the customer's Zoho CRM deals to another stage (e.g. the customer accepted the " +
      "proposal). Names the deal by name, or uses their only open deal; the stage is matched " +
      "leniently against the account's stages. Staff only: for a customer, record what they " +
      "said with zoho_crm_add_note instead.",
    {
      ...customerKeys,
      deal: z
        .string()
        .optional()
        .describe("Deal name or id (default: the customer's only open deal)"),
      stage: z.string().describe('New stage, e.g. "Negotiation/Review" or "proposal"'),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      if (identity.trust !== "staff") throw toolError("PRECONDITION", STAFF_ONLY_MOVE);
      const contact = await contactFor(identity, args);
      const deals = await listDeals(contact.id);
      if (!deals.length) {
        throw toolError(
          "NOT_FOUND",
          `${fullName(contact)} has no deals in Zoho CRM. To open one, use zoho_crm_find_or_create_deal.`,
        );
      }
      const { deal, candidates } = pickDeal(deals, args.deal);
      if (!deal) {
        throw toolError(
          "BAD_INPUT",
          candidates.length > 1
            ? "The customer has more than one matching deal. Ask which one and pass its name."
            : `No deal of ${fullName(contact)} matches "${args.deal ?? ""}". Pass one of their deals by name.`,
          {
            details: { field: "deal", deals: candidatesOf(candidates.length ? candidates : deals) },
          },
        );
      }
      const stage = await stageFor(args.stage);
      if (norm(stage.value) === norm(deal.Stage) || norm(stage.name) === norm(deal.Stage)) {
        return {
          updated: false,
          deal: shapeDeal(deal),
          summary: `The deal "${deal.Deal_Name}" is already in stage ${stage.name}; nothing changed.`,
        };
      }
      await zohoPut(`/Deals/${encodeURIComponent(deal.id)}`, { Stage: stage.value });
      return {
        updated: true,
        deal: shapeDeal({ ...deal, Stage: stage.name }),
        summary: `Moved the deal "${deal.Deal_Name}" from ${deal.Stage} to ${stage.name}.`,
      };
    }),
  );
}

module.exports = { registerDealTools };
