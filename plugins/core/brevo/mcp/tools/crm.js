/**
 * CRM and activity tools: open a deal for the customer (or return the one they
 * already have), leave a note, record a custom event.
 *
 * Endpoints:
 *   GET  /crm/pipeline/details/all            https://developers.brevo.com/reference/get-all-pipelines
 *   GET  /crm/deals?filters[linkedContactsIds]= https://developers.brevo.com/reference/get-all-deals
 *   POST /crm/deals   { name, attributes: { pipeline, deal_stage, amount }, linkedContactsIds }
 *        https://developers.brevo.com/reference/create-a-deal  (201 { id })
 *   POST /crm/notes   { text (HTML), contactIds, dealIds }
 *        https://developers.brevo.com/reference/create-a-note  (200 { id })
 *   POST /events      { event_name, identifiers: { contact_id }, event_properties }
 *        https://developers.brevo.com/reference/create-event  (204)
 *        event_name: letters, digits, - and _, up to 255; properties up to 50 KB.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { brevoApi } = require("../lib/client");
const { handle, text, noteHtml, parseAmount, matchByName } = require("../lib/format");
const { contactEmailFor, isStaff } = require("../lib/identity");
const brevo = require("../lib/brevo");

const EMAIL_ARG = z
  .string()
  .optional()
  .describe(
    "The customer's email, e.g. ana@example.com. Optional for a verified customer (their own " +
      "email is used); required in the dashboard playground.",
  );

const MAX_NOTE = 5000;
const MAX_EVENT_BYTES = 50 * 1024;

async function resolvePipeline(query) {
  const pipelines = await brevo.getPipelines();
  if (!pipelines.length) {
    throw toolError("PRECONDITION", "Brevo has no deal pipeline. Your team must create one first.");
  }
  if (text(query)) return brevo.pick(pipelines, query, (p) => p.name, "pipeline");
  if (pipelines.length === 1) return pipelines[0];
  throw toolError(
    "BAD_INPUT",
    `Which pipeline? There are several: ${pipelines.map((p) => p.name).join(", ")}. Use the one ` +
      "your playbook names.",
    { details: { pipelines: pipelines.map((p) => p.name) } },
  );
}

function resolveStage(pipeline, query) {
  if (!pipeline.stages.length) {
    throw toolError("PRECONDITION", `The pipeline ${pipeline.name} has no stages.`);
  }
  if (!text(query)) return pipeline.stages[0];
  return brevo.pick(pipeline.stages, query, (s) => s.name, `stage in ${pipeline.name}`);
}

/** The trimmed view of a deal a reply needs. */
function dealView(deal, pipelines) {
  const a = deal.attributes ?? {};
  const pipeline = pipelines.find((p) => p.id === String(a.pipeline));
  const stage = pipeline?.stages.find((s) => s.id === String(a.deal_stage));
  return {
    id: String(deal.id),
    name: brevo.dealName(deal),
    amount: a.amount ?? null,
    pipeline: pipeline?.name ?? null,
    stage: stage?.name ?? null,
  };
}

/** One of the contact's deals by id or name. Ambiguity is a question for the customer. */
function pickDeal(deals, query) {
  const { match, candidates } = matchByName(deals, query, brevo.dealName);
  if (match) return match;
  if (candidates.length > 1) {
    throw toolError(
      "BAD_INPUT",
      `"${query}" matches several of this contact's deals: ${candidates.map(brevo.dealName).join(", ")}. Ask which one.`,
      {
        details: {
          matches: candidates.map((d) => ({ id: String(d.id), name: brevo.dealName(d) })),
        },
      },
    );
  }
  throw toolError(
    "NOT_FOUND",
    `This contact has no deal called "${query}".` +
      (deals.length
        ? ` Their deals: ${deals.map(brevo.dealName).join(", ")}.`
        : " They have no deals."),
  );
}

async function createNote(body, { contactId, dealId }) {
  const payload = { text: noteHtml(body), contactIds: [contactId] };
  if (dealId) payload.dealIds = [dealId];
  const res = await brevoApi("POST", "/crm/notes", { body: payload });
  return res?.id ? String(res.id) : null;
}

async function createDeal({ email, name, amount, pipeline, stage, note }, extra) {
  const address = contactEmailFor(extra, email);
  const dealName = text(name);
  if (!dealName) {
    throw toolError("BAD_INPUT", "Give the deal a name, e.g. 'Annual plan, 20 seats'.");
  }
  // What a deal is worth and how far it has got are the sales team's call: a
  // customer's deal starts at the first stage with no amount.
  const staff = isStaff(extra);
  const hasAmount = amount !== undefined && amount !== null && amount !== "";
  const ignored = staff ? [] : [text(stage) && "stage", hasAmount && "amount"].filter(Boolean);
  const chosenPipeline = await resolvePipeline(pipeline);
  const chosenStage = resolveStage(chosenPipeline, staff ? stage : undefined);
  const value = staff && hasAmount ? parseAmount(amount) : undefined;
  const noteText = text(note);
  if (noteText && noteText.length > MAX_NOTE) {
    throw toolError("BAD_INPUT", `Keep the note under ${MAX_NOTE} characters.`);
  }

  const contact = await brevo.findContact(address);
  let contactId = contact ? Number(contact.id) : null;
  const contactCreated = !contact;
  if (!contact) contactId = await brevo.createContact({ email: address });

  // Find before create: a deal with the same name on this contact is the same request.
  if (!contactCreated) {
    const same = (await brevo.contactDeals(contactId)).find((d) =>
      brevo.sameDealName(brevo.dealName(d), dealName),
    );
    if (same) {
      const view = dealView(same, await brevo.getPipelines());
      return {
        deal: view,
        created: false,
        summary: `${address} already has the deal "${view.name}" (${view.stage ?? "no stage"}); nothing new was created.`,
        next: "To add context to it, use brevo_add_note with this deal.",
      };
    }
  }

  const attributes = { pipeline: chosenPipeline.id, deal_stage: chosenStage.id };
  if (value !== undefined) attributes.amount = value;
  const res = await brevoApi("POST", "/crm/deals", {
    body: { name: dealName, attributes, linkedContactsIds: [contactId] },
  });
  const dealId = res?.id ? String(res.id) : null;
  const deal = {
    id: dealId,
    name: dealName,
    amount: value ?? null,
    pipeline: chosenPipeline.name,
    stage: chosenStage.name,
  };
  const summary =
    `Opened the deal "${dealName}" for ${address} in ${chosenPipeline.name} → ${chosenStage.name}.` +
    (ignored.length ? ` The ${ignored.join(" and ")} asked for were not used: the sales team sets those.` : "");
  const extraFields = ignored.length ? { ignored } : {};

  if (!noteText) return { deal, created: true, contactCreated, ...extraFields, summary };
  // The deal exists now; a failed note must not read as a failed deal (no retry of the deal).
  try {
    const noteId = await createNote(noteText, { contactId, dealId });
    return {
      deal,
      created: true,
      contactCreated,
      noteId,
      ...extraFields,
      summary: `${summary} Added the note.`,
    };
  } catch (err) {
    return {
      deal,
      created: true,
      contactCreated,
      ...extraFields,
      noteAdded: false,
      summary: `${summary} The note was not saved (${err.message}).`,
      next:
        err?.code === "OUTCOME_UNKNOWN"
          ? "Brevo may still have saved the note. Do not create the deal again."
          : "Do not create the deal again; use brevo_add_note with this deal to retry the note.",
    };
  }
}

async function addNote({ email, note, deal }, extra) {
  const address = contactEmailFor(extra, email);
  const body = text(note);
  if (!body) {
    throw toolError("BAD_INPUT", "The note is empty. Write what happened in the conversation.");
  }
  if (body.length > MAX_NOTE) {
    throw toolError("BAD_INPUT", `Keep the note under ${MAX_NOTE} characters.`);
  }
  const contact = await brevo.requireContact(address);
  const contactId = Number(contact.id);
  let chosen = null;
  if (text(deal)) chosen = pickDeal(await brevo.contactDeals(contactId), deal);
  const noteId = await createNote(body, { contactId, dealId: chosen ? String(chosen.id) : null });
  return {
    noteId,
    summary: chosen
      ? `Added a note to ${address} and their deal "${brevo.dealName(chosen)}" in Brevo.`
      : `Added a note to ${address} in Brevo.`,
  };
}

/** "Requested callback" → "requested_callback"; only letters, digits, - and _. */
function eventName(value) {
  const name = String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .replace(/[\s.]+/g, "_")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 255);
  if (!name) throw toolError("BAD_INPUT", "Which event? Pass its name, e.g. requested_callback.");
  return name;
}

async function trackEvent({ email, event, properties }, extra) {
  const address = contactEmailFor(extra, email);
  const name = eventName(event);
  const props = {};
  for (const [key, value] of Object.entries(properties ?? {})) {
    const k = eventName(key);
    props[k] = value;
  }
  if (Buffer.byteLength(JSON.stringify(props)) > MAX_EVENT_BYTES) {
    throw toolError("BAD_INPUT", "The event properties are too large. Keep them short.");
  }
  // Events are attached to an existing contact only; this tool never creates one.
  const contact = await brevo.requireContact(address);
  const body = { event_name: name, identifiers: { contact_id: Number(contact.id) } };
  if (Object.keys(props).length) body.event_properties = props;
  await brevoApi("POST", "/events", { body });
  return { event: name, summary: `Recorded the event "${name}" for ${address} in Brevo.` };
}

function registerCrmTools(server) {
  server.tool(
    "brevo_create_deal",
    "Open a Brevo CRM deal for the customer, e.g. when they ask for a quote or a demo, linked " +
      "to their contact. Finds before it creates: if they already have a deal with the same " +
      "name it is returned instead. Pipeline and stage are matched by name; the only pipeline " +
      "and its first stage are used when not given. Creates the contact if the email is new. " +
      "Optionally adds a note to the new deal. For a customer the deal always starts at the " +
      "first stage with no amount (staff set those).",
    {
      email: EMAIL_ARG,
      name: z.string().describe("Deal name, e.g. 'Annual plan, 20 seats'."),
      amount: z
        .union([z.number(), z.string()])
        .optional()
        .describe("Estimated value in normal units, e.g. 1200.50 or '1.200,50'. Staff only."),
      pipeline: z.string().optional().describe("Pipeline name or id. Optional when there is one."),
      stage: z
        .string()
        .optional()
        .describe("Stage name or id, staff only. Defaults to (and for customers is) the first stage."),
      note: z
        .string()
        .optional()
        .describe("Optional context for the sales team, saved as a note on the deal."),
    },
    handle(createDeal),
  );

  server.tool(
    "brevo_add_note",
    "Leave a note on the customer's Brevo contact (and optionally one of their deals) so the " +
      "team sees what happened in the conversation, e.g. 'Asked for a quote for 20 seats; " +
      "prefers annual billing.' The contact must already exist.",
    {
      email: EMAIL_ARG,
      note: z.string().describe("The note text, plain language, a few sentences at most."),
      deal: z
        .string()
        .optional()
        .describe("Optional: name or id of one of the customer's deals to attach the note to."),
    },
    handle(addNote),
  );

  server.tool(
    "brevo_track_event",
    "Record a custom event on the customer's Brevo contact (e.g. 'requested_callback', " +
      "'asked_for_quote') so Brevo automations and segments can react to it. Use the event " +
      "names your team's playbook gives you. The contact must already exist.",
    {
      email: EMAIL_ARG,
      event: z.string().describe("Event name, e.g. requested_callback."),
      properties: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe(
          'Optional short details stored with the event, e.g. {"plan": "Pro", "seats": 20}.',
        ),
    },
    handle(trackEvent),
  );
}

module.exports = { registerCrmTools, eventName };
