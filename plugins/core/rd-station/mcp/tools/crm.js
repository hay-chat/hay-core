/**
 * RD Station CRM tools (API v1): open a deal for a customer, and leave the
 * sales team a note or a follow-up task on it.
 *
 *   rdstation_crm_create_deal  GET /contacts → GET /deal_pipelines|/deal_stages → POST /deals
 *                              (→ GET + PUT /contacts/{id} to link an existing contact, POST /activities)
 *   rdstation_crm_add_note     POST /activities
 *   rdstation_crm_create_task  POST /tasks
 *
 * In the CRM, notes and tasks belong to a deal, not to a contact; given a
 * customer's email or phone these tools use that customer's one open deal.
 * Notes and tasks are written only for staff or the verified customer on the
 * deal; anyone else gets one refusal whatever the CRM holds. create_deal is the
 * hand-off for an unverified visitor: it answers the same whether or not a
 * contact or deal existed and returns no ids or names to them.
 * https://developers.rdstation.com/reference/crm-v1-create-deal
 * https://developers.rdstation.com/reference/crm-v1-create-activity
 * https://developers.rdstation.com/reference/crm-v1-create-task
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, compact, shapeDeal } = require("../lib/format");
const { callerIdentity, maySee, isVerifiedOwner } = require("../lib/access");
const { contactKeys, fold, matchByName, parseDueDate, parseTime } = require("../lib/input");
const crm = require("../lib/crm");

const emailArg = z.string().optional().describe("Customer's email, e.g. ana@example.com.");
const phoneArg = z
  .string()
  .optional()
  .describe("Customer's phone with area code, e.g. +55 11 98765-4321 or 11987654321.");
const dealIdArg = z
  .string()
  .optional()
  .describe(
    "RD Station CRM deal id, e.g. from rdstation_crm_create_deal or rdstation_find_contact. Staff or the verified customer only.",
  );

/** Task types the CRM accepts, and what people call them. */
const TASK_TYPES = {
  call: ["call", "ligacao", "ligar", "phone", "telefone"],
  email: ["email", "e-mail"],
  meeting: ["meeting", "reuniao"],
  task: ["task", "tarefa", "follow-up", "followup", "other", "outro"],
  lunch: ["lunch", "almoco"],
  visit: ["visit", "visita"],
  whatsapp: ["whatsapp", "zap", "wpp"],
};

function taskType(value) {
  if (!value) return "task";
  const v = fold(value);
  const hit = Object.entries(TASK_TYPES).find(([, names]) => names.includes(v));
  return hit ? hit[0] : "task";
}

const isOpen = (deal) => crm.dealStatus(deal) === "open";
const dealIdOf = (deal) => deal.id || deal._id;

/** Whether the caller may see one of these CRM contacts (staff, or the verified customer on it). */
const seesAny = (identity, contacts) =>
  identity.trust === "staff" ||
  contacts.some((c) => maySee(identity, crm.emailsOf(c), crm.phonesOf(c)));

/**
 * Refusal for a caller who may not use a contact's deals (not staff, not the
 * verified customer on them). The same whatever the CRM holds, so it says
 * nothing about whether a contact or deal exists.
 */
const notTheirDeal = () =>
  toolError(
    "PRECONDITION",
    "NOT DONE. Notes and tasks go only on a verified customer's own deal. To pass this " +
      "customer's request to the sales team, use rdstation_crm_create_deal with a note.",
  );

/**
 * The deal a note or task goes on: the given id (staff, or the verified customer
 * on the deal), or the customer's one open deal. Only staff and the verified
 * customer on the contact get this far; anyone else gets notTheirDeal() whether
 * or not a contact or deal exists, so these tools are not an existence oracle
 * and never write a visitor's unverified words onto someone's deal.
 */
async function resolveDeal(args, identity) {
  if (identity.trust !== "staff" && identity.trust !== "verified") throw notTheirDeal();
  if (args.deal_id) {
    const deal = await crm.getDeal(args.deal_id.trim());
    if (identity.trust === "staff") {
      if (!deal) throw toolError("NOT_FOUND", `No RD Station CRM deal has the id ${args.deal_id}. Check the id.`);
      return deal;
    }
    if (!deal || !seesAny(identity, await crm.getDealContacts(dealIdOf(deal)))) throw notTheirDeal();
    return deal;
  }
  const keys = contactKeys(args);
  const contacts = await crm.findContacts(keys);
  if (identity.trust !== "staff" && !isVerifiedOwner(identity, keys) && !seesAny(identity, contacts)) {
    throw notTheirDeal();
  }
  if (!contacts.length) {
    throw toolError(
      "NOT_FOUND",
      `No RD Station CRM contact with ${keys.email || keys.phone}. Open a deal for them with ` +
        "rdstation_crm_create_deal first.",
    );
  }
  const open = contacts.flatMap((c) => (c.deals || []).filter(isOpen));
  if (!open.length) {
    throw toolError(
      "NOT_FOUND",
      "This customer has no open deal in RD Station CRM. Open one with rdstation_crm_create_deal " +
        "(it takes a note), then add the task to it.",
    );
  }
  if (open.length > 1) {
    throw toolError(
      "BAD_INPUT",
      `This customer has ${open.length} open deals. Ask which one and pass its deal_id.`,
      { details: { deals: open.map((d) => ({ id: dealIdOf(d), name: d.name?.trim() })) } },
    );
  }
  return (await crm.getDeal(dealIdOf(open[0]))) || open[0];
}

/**
 * The one answer a caller who may not see the CRM gets from
 * rdstation_crm_create_deal: no ids, names, or hint of what already existed.
 */
const passedOn = (warnings) =>
  compact({
    recorded: true,
    warning: warnings.length
      ? "Part of the request was not saved in RD Station CRM; let the team know."
      : undefined,
    summary: "Passed the request to the sales team in RD Station CRM.",
  });

const dealLabel = (deal) => (deal.name ? `"${deal.name.trim()}"` : "the customer's deal");

function registerCrmTools(server) {
  server.tool(
    "rdstation_crm_create_deal",
    "Open a deal (negociação) in RD Station CRM for a customer who wants to buy, asked for a " +
      "quote or a callback. Uses their existing CRM contact (by email or phone) or creates one, " +
      "puts the deal in the first stage of the configured sales pipeline (or the stage you name), " +
      "and can add a first note with what they asked for. If the customer already has an open " +
      "deal with the same name, returns it instead of creating a duplicate. For a caller who is " +
      "not staff or the verified customer, the answer only confirms the request was passed on " +
      "(no deal ids). Follow up with rdstation_crm_create_task to schedule a callback.",
    {
      email: emailArg,
      phone: phoneArg,
      name: z.string().optional().describe("Customer's full name, used for a new contact."),
      deal_name: z
        .string()
        .optional()
        .describe('Deal name, e.g. "Plano Pro - Ana Souza". Default: the customer\'s name.'),
      stage: z.string().optional().describe("Stage name in the pipeline, e.g. Sem contato. Default: the first stage."),
      pipeline: z.string().optional().describe("Sales pipeline name. Default: the plugin setting, else the default pipeline."),
      note: z.string().optional().describe("First note on the deal: what the customer asked for, in a sentence or two."),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const keys = contactKeys(args);
      const customerName = args.name?.trim();
      const dealName = args.deal_name?.trim() || customerName || keys.email || keys.phone;

      const [contacts, placement] = await Promise.all([
        crm.findContacts(keys),
        crm.pipelineStages(args.pipeline?.trim() || process.env.RD_CRM_PIPELINE?.trim()),
      ]);
      const contact = contacts[0];
      // Staff and the verified customer (their own keys or record) see what exists;
      // anyone else gets one answer whatever is in the CRM, with no ids or names.
      const visible =
        identity.trust === "staff" ||
        isVerifiedOwner(identity, keys) ||
        (contact ? maySee(identity, crm.emailsOf(contact), crm.phonesOf(contact)) : false);

      // A note from a caller we could not tie to the record is marked for the sales team.
      const noteText = args.note?.trim()
        ? visible
          ? args.note.trim()
          : `[Unverified chat input: identity not verified. Check before acting on it.] ${args.note.trim()}`
        : "";

      const duplicate = (contact?.deals || []).find((d) => isOpen(d) && fold(d.name) === fold(dealName));
      if (duplicate && visible) {
        return compact({
          created: false,
          dealId: dealIdOf(duplicate),
          dealName: duplicate.name?.trim(),
          summary:
            "The customer already has an open deal with this name in RD Station CRM; no new deal " +
            "was created. Add a note or task to it with its dealId.",
        });
      }
      if (duplicate) {
        // Keep the visitor's request without telling them the deal existed.
        const warnings = [];
        if (args.note?.trim()) {
          try {
            const user = await crm.me();
            await crm.createNote({ deal_id: dealIdOf(duplicate), text: noteText, user_id: user?.id });
          } catch (err) {
            warnings.push(err.message);
          }
        }
        return passedOn(warnings);
      }

      if (!placement.stages.length) {
        throw toolError("PRECONDITION", "The RD Station CRM sales pipeline has no stages to put the deal in.");
      }
      // Only staff choose the stage; everyone else starts at the first one.
      const stage = args.stage && identity.trust === "staff"
        ? matchByName(placement.stages, args.stage, {
            what: "stage in this pipeline",
            alsoMatch: (s) => [s.nickname],
          })
        : placement.stages[0];

      const body = { deal: { name: dealName, deal_stage_id: stage.id || stage._id } };
      if (!contact) {
        body.contacts = [
          compact({
            name: customerName || keys.email || keys.phone,
            emails: keys.email ? [{ email: keys.email }] : undefined,
            phones: keys.phone ? [{ phone: keys.phone, type: "cellphone" }] : undefined,
          }),
        ];
      }
      const created = await crm.createDeal(body);
      const dealId = dealIdOf(created);
      const warnings = [];

      if (contact) {
        try {
          await crm.linkDealToContact(contact.id || contact._id, dealId);
        } catch (err) {
          warnings.push(`The deal was created but not linked to the contact (${err.message}). Link it in RD Station CRM.`);
        }
      }

      if (args.note?.trim()) {
        try {
          const user = await crm.me();
          await crm.createNote({ deal_id: dealId, text: noteText, user_id: user?.id });
        } catch (err) {
          warnings.push(`The deal was created but the note was not saved (${err.message}). Add it with rdstation_crm_add_note.`);
        }
      }

      if (!visible) return passedOn(warnings);
      const stageName = stage.name;
      const pipelineName = placement.pipeline?.name || created?.deal_pipeline?.name;
      return compact({
        created: true,
        deal: shapeDeal({ ...created, deal_stage: created?.deal_stage || { name: stageName } }),
        contact: contact ? "existing" : "created",
        warnings,
        summary:
          `Opened the deal "${dealName}" in RD Station CRM` +
          (pipelineName ? ` (${pipelineName}, stage ${stageName})` : ` (stage ${stageName})`) +
          (contact ? " on the customer's existing contact." : " with a new contact.") +
          (warnings.length ? ` ${warnings.join(" ")}` : ""),
      });
    }),
  );

  server.tool(
    "rdstation_crm_add_note",
    "Add a note to a deal in RD Station CRM so the sales team sees what the customer said in the " +
      "chat. Give the customer's email or phone to use their one open deal (if they have several, " +
      "you are asked which), or a deal_id. Staff, or the verified customer on their own deal " +
      "only; for anyone else use rdstation_crm_create_deal with a note.",
    {
      deal_id: dealIdArg,
      email: emailArg,
      phone: phoneArg,
      text: z.string().describe("The note, e.g. \"Asked for a quote for 20 seats; prefers WhatsApp.\""),
    },
    handle(async (args, extra) => {
      const text = args.text?.trim();
      if (!text) throw toolError("BAD_INPUT", "The note is empty.");
      const deal = await resolveDeal(args, callerIdentity(extra));
      const user = await crm.me();
      await crm.createNote({ deal_id: dealIdOf(deal), text, user_id: user?.id });
      return compact({
        dealId: dealIdOf(deal),
        summary: `Added the note to ${dealLabel(deal)} in RD Station CRM.`,
      });
    }),
  );

  server.tool(
    "rdstation_crm_create_task",
    "Create a follow-up task (call back, send a proposal, WhatsApp) on a deal in RD Station CRM, " +
      "assigned to the deal's owner. Give the customer's email or phone to use their one open " +
      "deal, or a deal_id. Staff, or the verified customer on their own deal only; for anyone " +
      "else use rdstation_crm_create_deal with a note. Dates are Brasília time; default: " +
      "tomorrow at 09:00.",
    {
      deal_id: dealIdArg,
      email: emailArg,
      phone: phoneArg,
      subject: z.string().describe("What to do, e.g. \"Ligar para Ana sobre o plano Pro\"."),
      type: z
        .string()
        .optional()
        .describe("call, email, meeting, whatsapp, visit, lunch or task (default). Portuguese names work too."),
      date: z.string().optional().describe('Due date: YYYY-MM-DD, DD/MM/YYYY, "today" or "tomorrow" (default).'),
      time: z.string().optional().describe("Due time HH:MM, e.g. 14:30. Default 09:00."),
      notes: z.string().optional().describe("Details for whoever does the task."),
    },
    handle(async (args, extra) => {
      const subject = args.subject?.trim();
      if (!subject) throw toolError("BAD_INPUT", "The task needs a subject.");
      const date = parseDueDate(args.date);
      const hour = parseTime(args.time);
      const type = taskType(args.type);
      const deal = await resolveDeal(args, callerIdentity(extra));
      const ownerId = deal.user?.id || deal.user?._id || (await crm.me())?.id;
      const task = await crm.createTask(
        compact({
          deal_id: dealIdOf(deal),
          subject,
          type,
          date,
          hour,
          notes: args.notes?.trim(),
          done: false,
          user_ids: ownerId ? [ownerId] : undefined,
        }),
      );
      return compact({
        taskId: task?.id || task?._id,
        dealId: dealIdOf(deal),
        due: `${date} ${hour} (America/Sao_Paulo)`,
        type,
        summary:
          `Created the ${type} task "${subject}" on ${dealLabel(deal)} for ${date} at ${hour}` +
          (deal.user?.name ? `, assigned to ${deal.user.name}` : "") +
          ".",
      });
    }),
  );
}

module.exports = { registerCrmTools };
