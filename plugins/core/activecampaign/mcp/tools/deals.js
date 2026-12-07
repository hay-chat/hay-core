/**
 * Deal tools: open a deal for the customer (or find the one already open) and
 * move a deal to another stage of its pipeline.
 *
 * Endpoints:
 *   GET  /contacts/{id}/deals   https://developers.activecampaign.com/reference/retrieve-contact-deals
 *   GET  /dealGroups            https://developers.activecampaign.com/reference/list-all-pipelines
 *   POST /deals                 https://developers.activecampaign.com/reference/create-a-deal-new
 *        value in cents, currency lowercase ISO, group (pipeline) and/or stage, owner
 *        when the pipeline does not auto-assign
 *   PUT  /deals/{id}            https://developers.activecampaign.com/reference/update-a-deal-new
 *        send both group and stage; a stage outside the pipeline is a 422
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { acApi } = require("../lib/client");
const { handle, text, norm, parseAmount, formatCents } = require("../lib/format");
const { contactEmailFor, isStaff } = require("../lib/identity");
const ac = require("../lib/activecampaign");
const { dealView, pickDeal } = require("./contacts");

const EMAIL_ARG = z
  .string()
  .optional()
  .describe(
    "The customer's email, e.g. ana@example.com. Optional for a verified customer (their own " +
      "email is used); required in the dashboard playground.",
  );

async function resolvePipeline(query) {
  const pipelines = await ac.getPipelines();
  if (!pipelines.length) {
    throw toolError(
      "PRECONDITION",
      "ActiveCampaign has no deal pipelines. Your team must create one first.",
    );
  }
  if (text(query)) return ac.pick(pipelines, query, (p) => p.title, "pipeline");
  if (pipelines.length === 1) return pipelines[0];
  throw toolError(
    "BAD_INPUT",
    `Which pipeline? There are several: ${pipelines.map((p) => p.title).join(", ")}. Use the one ` +
      "your playbook names.",
    { details: { pipelines: pipelines.map((p) => p.title) } },
  );
}

function resolveStage(pipeline, query) {
  if (!pipeline.stages.length) {
    throw toolError("PRECONDITION", `The pipeline ${pipeline.title} has no stages.`);
  }
  if (!text(query)) return pipeline.stages[0];
  return ac.pick(pipeline.stages, query, (s) => s.title, `stage in ${pipeline.title}`);
}

async function createDeal({ email, title, value, currency, pipeline, stage, description }, extra) {
  const address = contactEmailFor(extra, email);
  const dealTitle = text(title);
  if (!dealTitle)
    throw toolError("BAD_INPUT", "Give the deal a title, e.g. 'Annual plan, 20 seats'.");
  // What a deal is worth and how far it has got are the sales team's call: a
  // customer's deal starts at the first stage with no value.
  const staff = isStaff(extra);
  const ignored = staff
    ? []
    : [text(stage) && "stage", value !== undefined && value !== null && value !== "" && "value"].filter(Boolean);
  const chosenPipeline = await resolvePipeline(pipeline);
  const chosenStage = resolveStage(chosenPipeline, staff ? stage : undefined);
  const cents =
    !staff || value === undefined || value === null || value === ""
      ? 0
      : Math.round(parseAmount(value) * 100);
  const code = (text(currency) || chosenPipeline.currency || "usd").toLowerCase();
  if (!/^[a-z]{3}$/.test(code)) {
    throw toolError(
      "BAD_INPUT",
      `"${currency}" is not a currency code. Use a 3-letter code like USD, EUR or BRL.`,
    );
  }

  const { contact, created: contactCreated } = await ac.ensureContact(address);

  // Find before create: an open deal with the same title is the same request.
  if (!contactCreated) {
    const deals = await ac.contactDeals(contact.id);
    const same = deals.find((d) => Number(d.status) === 0 && norm(d.title) === norm(dealTitle));
    if (same) {
      const view = dealView(same, await ac.getPipelines());
      return {
        deal: view,
        created: false,
        summary: `${address} already has an open deal "${view.title}" (${view.stage ?? "no stage"}); nothing new was created.`,
      };
    }
  }

  const deal = {
    title: dealTitle,
    value: cents,
    currency: code,
    contact: String(contact.id),
    group: chosenPipeline.id,
    stage: chosenStage.id,
  };
  if (text(description)) deal.description = text(description).slice(0, 1000);
  if (!chosenPipeline.autoassign) {
    const me = await ac.currentUser();
    if (me?.id) deal.owner = String(me.id);
  }

  const res = await acApi("POST", "/deals", { body: { deal } });
  const id = res?.deal?.id ? String(res.deal.id) : null;
  return {
    deal: {
      id,
      title: dealTitle,
      value: formatCents(cents, code),
      status: "open",
      pipeline: chosenPipeline.title,
      stage: chosenStage.title,
    },
    created: true,
    ...(ignored.length ? { ignored } : {}),
    summary:
      `Opened the deal "${dealTitle}" (${formatCents(cents, code)}) for ${address} in ${chosenPipeline.title} → ${chosenStage.title}.` +
      (ignored.length ? ` The ${ignored.join(" and ")} asked for were not used: the sales team sets those.` : ""),
  };
}

const STAFF_ONLY_MOVE =
  "NOT DONE. Moving a deal to another stage is the sales team's call, so it is not done from a " +
  "customer conversation. Leave the team a note with activecampaign_add_note instead.";

async function moveDealStage({ email, deal, stage }, extra) {
  if (!isStaff(extra)) throw toolError("PRECONDITION", STAFF_ONLY_MOVE);
  const address = contactEmailFor(extra, email);
  if (!text(stage)) throw toolError("BAD_INPUT", "Which stage should the deal move to?");
  const contact = await ac.requireContact(address);
  const deals = await ac.contactDeals(contact.id);
  let chosen;
  if (text(deal)) {
    chosen = pickDeal(deals, deal);
  } else {
    const open = deals.filter((d) => Number(d.status) === 0);
    if (open.length !== 1) {
      throw toolError(
        open.length ? "BAD_INPUT" : "NOT_FOUND",
        open.length
          ? `${address} has several open deals: ${open.map((d) => d.title).join(", ")}. Ask which one.`
          : `${address} has no open deal to move.`,
      );
    }
    chosen = open[0];
  }
  if (Number(chosen.status) !== 0) {
    throw toolError(
      "PRECONDITION",
      `The deal "${chosen.title}" is already ${ac.DEAL_STATUS[Number(chosen.status)]}; its stage is not changed here. Hand it to the team.`,
    );
  }
  const pipelines = await ac.getPipelines();
  const pipeline = pipelines.find((p) => p.id === String(chosen.group));
  if (!pipeline) {
    throw toolError(
      "NOT_FOUND",
      `The pipeline of the deal "${chosen.title}" is not visible to this connection.`,
    );
  }
  const target = resolveStage(pipeline, stage);
  if (target.id === String(chosen.stage)) {
    return {
      deal: dealView(chosen, pipelines),
      moved: false,
      summary: `The deal "${chosen.title}" is already in ${target.title}.`,
    };
  }
  const from = pipeline.stages.find((s) => s.id === String(chosen.stage))?.title ?? "its stage";
  await acApi("PUT", `/deals/${encodeURIComponent(chosen.id)}`, {
    body: { deal: { group: pipeline.id, stage: target.id } },
  });
  return {
    deal: { ...dealView(chosen, pipelines), stage: target.title },
    moved: true,
    summary: `Moved the deal "${chosen.title}" from ${from} to ${target.title} (${pipeline.title}).`,
  };
}

function registerDealTools(server) {
  server.tool(
    "activecampaign_create_deal",
    "Open a sales deal for the customer, e.g. when they ask for a quote or a demo. Finds before " +
      "it creates: if they already have an open deal with the same title it is returned " +
      "instead. Pipeline and stage are matched by name; the only pipeline and its first stage " +
      "are used when not given. Creates the contact if the email is new. Value is in normal " +
      "units (1200.50), not cents. For a customer the deal always starts at the first stage " +
      "with no value (staff set those).",
    {
      email: EMAIL_ARG,
      title: z.string().describe("Deal title, e.g. 'Annual plan, 20 seats'."),
      value: z
        .union([z.number(), z.string()])
        .optional()
        .describe("Estimated value in normal units, e.g. 1200.50 or '1.200,50'. Staff only; defaults to 0."),
      currency: z
        .string()
        .optional()
        .describe(
          "3-letter currency code, e.g. USD, EUR, BRL. Defaults to the pipeline's currency.",
        ),
      pipeline: z
        .string()
        .optional()
        .describe("Pipeline name or id. Optional when there is only one."),
      stage: z
        .string()
        .optional()
        .describe("Stage name or id. Defaults to the pipeline's first stage."),
      description: z
        .string()
        .optional()
        .describe("Short context for the sales team, max 1000 characters."),
    },
    handle(createDeal),
  );

  server.tool(
    "activecampaign_move_deal_stage",
    "Move one of the customer's open deals to another stage of its pipeline, e.g. from " +
      "'Contacted' to 'Demo scheduled'. The deal is picked by title or id (optional when they " +
      "have exactly one open deal). Staff only (dashboard playground): a customer cannot move " +
      "their deal. Won or lost deals are not changed.",
    {
      email: EMAIL_ARG,
      deal: z
        .string()
        .optional()
        .describe("Deal title or id. Optional when the customer has one open deal."),
      stage: z.string().describe("Target stage name or id, e.g. Demo scheduled."),
    },
    handle(moveDealStage),
  );
}

module.exports = { registerDealTools };
