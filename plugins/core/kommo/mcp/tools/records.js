/**
 * Records for the team: "log what happened" and "have someone follow up".
 *
 *   kommo_add_note     contact → (their lead) → POST /api/v4/{leads|contacts}/notes
 *   kommo_create_task  contact → (their lead) → POST /api/v4/tasks, assigned to the
 *                      lead's or contact's responsible user
 *
 * Anyone may use them on the contact the customer named: they only add records.
 * The answer shows the contact's details only to staff or that verified customer,
 * and only they may attach the record to one of the contact's leads: anyone else
 * could otherwise test which leads belong to an email or phone.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, cleanId, matchByName, norm, parseDeadline } = require("../lib/format");
const { identityOf, contactToAnnotate, canSee, unverified } = require("../lib/access");
const { leadIdsOf, getLeads, addNote, createContact } = require("../lib/kommo");
const { kommoPost } = require("../lib/client");

const targetArgs = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z.string().optional().describe("Customer's phone number with area code, any format"),
  contact_id: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Kommo contact id, when an earlier tool returned it"),
  lead_id: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Kommo lead id of this contact to attach to (staff or the verified customer)"),
  lead: z.string().optional().describe("Name (or part of it) of the customer's lead to attach to"),
};

/** Kommo's two default task types (https://developers.kommo.com/reference/tasks). */
const TASK_TYPES = {
  1: {
    name: "Follow-up",
    words: [
      "follow up",
      "followup",
      "follow",
      "call",
      "phone",
      "ligar",
      "ligacao",
      "retorno",
      "email",
      "e mail",
      "task",
      "tarefa",
      "contact",
      "contato",
    ],
  },
  2: { name: "Meeting", words: ["meeting", "meet", "demo", "reuniao", "encontro", "visita"] },
};

function taskTypeId(wanted) {
  const asked = norm(wanted || "follow up");
  for (const [id, type] of Object.entries(TASK_TYPES)) {
    if (type.words.includes(asked) || norm(type.name) === asked) return Number(id);
  }
  throw toolError(
    "BAD_INPUT",
    `"${wanted}" is not a task type. Use "follow-up" (call, email, reply) or "meeting".`,
    { details: { field: "type" } },
  );
}

/**
 * The contact the customer named. Staff get NOT_FOUND when nobody has that
 * email or phone; anyone else gets a new contact for it, so the answer does not
 * reveal whether the contact existed. `visible`: staff, or the verified
 * customer on the contact.
 */
async function requireContact(identity, args) {
  const found = await contactToAnnotate(identity, args);
  if (found.contact) return found;
  if (identity.trust === "staff") {
    throw toolError(
      "NOT_FOUND",
      "No Kommo contact has that email or phone. For a sales question use kommo_create_lead, " +
        "which creates the contact and the lead.",
    );
  }
  const { email, phone } = found.keys;
  const contact = await createContact({ name: email || phone, email, phone });
  return { ...found, contact, visible: canSee(identity, contact) };
}

/**
 * The contact's lead named by id or name, or null. A lead id must be one of the
 * contact's leads. Only staff or the verified customer may name a lead: anyone
 * else would learn which leads the contact has.
 */
async function leadOf(contact, args, visible) {
  const leadId = cleanId(args.lead_id, "lead_id");
  const leadName = clean(args.lead);
  if (leadId === undefined && !leadName) return null;
  if (!visible) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. Only a verified customer's leads can be named. Leave the lead out; the team " +
        "will see the record on the contact.",
    );
  }
  if (leadId !== undefined) {
    if (!leadIdsOf(contact).includes(leadId)) {
      throw toolError("PRECONDITION", "NOT DONE. That lead is not linked to this contact.");
    }
    const [lead] = await getLeads([leadId]);
    if (!lead) throw toolError("NOT_FOUND", `No Kommo lead has the id ${leadId}.`);
    return lead;
  }
  const leads = await getLeads(leadIdsOf(contact));
  const { match } = matchByName(leads, leadName, (l) => l.name);
  if (!match) {
    throw toolError(
      "BAD_INPUT",
      `No single lead of this contact matches "${leadName}". Leave the lead out, or pass lead_id.`,
      {
        details: {
          field: "lead",
          leads: leads.slice(0, 10).map((l) => ({ id: l.id, name: l.name })),
        },
      },
    );
  }
  return match;
}

function registerRecordTools(server) {
  server.tool(
    "kommo_add_note",
    "Add a note for the team in Kommo to the customer's contact (found by email or phone), " +
      "or to one of their leads (lead_id or lead name): what they asked, what was promised, " +
      "new details they gave. Plain text; the customer does not see it.",
    {
      ...targetArgs,
      text: z.string().describe("The note, in plain text"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const text = clean(args.text);
      if (!text)
        throw toolError("BAD_INPUT", "Write the note's text.", { details: { field: "text" } });
      const { contact, visible } = await requireContact(identity, args);
      const lead = await leadOf(contact, args, visible);

      const body = visible ? text : unverified(text);
      const noteId = lead
        ? await addNote("leads", lead.id, body)
        : await addNote("contacts", contact.id, body);
      const who = visible ? contact.name : "the customer's contact";
      return {
        noteId,
        ...(lead ? { leadId: lead.id } : { contactId: visible ? contact.id : undefined }),
        summary: lead
          ? `Added the note to ${visible ? `the lead "${lead.name}"` : "the customer's lead"} in Kommo.`
          : `Added the note to ${who} in Kommo.`,
      };
    }),
  );

  server.tool(
    "kommo_create_task",
    "Create a task in Kommo for the team on the customer's contact (found by email or phone) " +
      "or one of their leads: a follow-up (call, email, reply) or a meeting, with what to do " +
      'and a deadline ("tomorrow", "in 3 days", 2026-12-24; default tomorrow) and optional ' +
      "time (default end of day). Times are read in time_zone (IANA, e.g. America/Sao_Paulo; " +
      "default UTC). Assigned to the lead's responsible user, else the contact's.",
    {
      ...targetArgs,
      text: z.string().describe('What to do, e.g. "Call Ana about the annual plan"'),
      type: z
        .string()
        .optional()
        .describe('Task type: "follow-up" (call, email, reply) or "meeting" (default follow-up)'),
      due_date: z
        .string()
        .optional()
        .describe(
          'Deadline date: "tomorrow", "in 3 days", 2026-12-24 or 24/12/2026 (default tomorrow)',
        ),
      due_time: z
        .string()
        .optional()
        .describe('Deadline time, e.g. "15:30" or "3pm" (default 23:59)'),
      time_zone: z
        .string()
        .optional()
        .describe("IANA time zone the date and time are in, e.g. America/Sao_Paulo (default UTC)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const text = clean(args.text);
      if (!text) {
        throw toolError("BAD_INPUT", "Say what the task is for.", { details: { field: "text" } });
      }
      const typeId = taskTypeId(clean(args.type));
      const deadline = parseDeadline({
        date: args.due_date,
        time: args.due_time,
        timeZone: args.time_zone,
      });
      const { contact, visible } = await requireContact(identity, args);
      const lead = await leadOf(contact, args, visible);
      const responsible = lead?.responsible_user_id ?? contact.responsible_user_id;

      const res = await kommoPost("/api/v4/tasks", [
        {
          text: visible ? text : unverified(text),
          task_type_id: typeId,
          complete_till: deadline.completeTill,
          entity_id: lead ? lead.id : contact.id,
          entity_type: lead ? "leads" : "contacts",
          ...(responsible ? { responsible_user_id: responsible } : {}),
        },
      ]);
      const on = lead
        ? visible
          ? `the lead "${lead.name}"`
          : "the customer's lead"
        : visible
          ? contact.name
          : "the customer's contact";
      return {
        taskId: res?._embedded?.tasks?.[0]?.id,
        type: TASK_TYPES[typeId].name,
        deadline: new Date(deadline.completeTill * 1000).toISOString(),
        readAs: deadline.readAs,
        ...(lead ? { leadId: lead.id } : {}),
        summary:
          `Created a ${TASK_TYPES[typeId].name.toLowerCase()} task "${text}" on ${on}, due ` +
          `${deadline.readAs}` +
          (visible && responsible ? ", assigned to the responsible user" : "") +
          ".",
      };
    }),
  );
}

module.exports = { registerRecordTools };
