/**
 * Records for the sales team: "log what happened" and "have someone follow up".
 *
 *   pipedrive_add_note            person → (their deal / lead) → POST /api/v1/notes
 *   pipedrive_schedule_follow_up  person → (their deal) → activity type → POST /api/v2/activities
 *
 * Anyone may use them on the person the customer named: they only add records.
 * The answer shows the person's details only to staff or that verified customer.
 * For anyone else (a "blind" caller, lib/access.js) the answer is the same
 * whether or not a contact has that email or phone: when none does, a contact
 * is created with it, and the record is labelled as unverified chat input.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, matchByName, norm, toNoteHtml, parseDue } = require("../lib/format");
const { identityOf, personToAnnotate, labelUnverified } = require("../lib/access");
const { listDeals, getDeal, activityTypes } = require("../lib/pipedrive");
const { pdGet, pdPost } = require("../lib/client");

const personArgs = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z.string().optional().describe("Customer's phone number with area code, any format"),
  person_id: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Pipedrive person id, when an earlier tool returned it"),
};

const dealArgs = {
  deal_id: z.union([z.number(), z.string()]).optional().describe("Pipedrive deal id to attach to"),
  deal: z.string().optional().describe("Title (or part of it) of the customer's deal to attach to"),
};

/** Synonyms customers and agents use, mapped onto Pipedrive's default type keys. */
const TYPE_SYNONYMS = {
  call: ["call", "phone", "phone call", "ring", "ligacao", "ligar", "telefonema"],
  email: ["email", "e mail", "mail"],
  meeting: ["meeting", "meet", "demo", "video call", "reuniao", "encontro"],
  task: ["task", "todo", "to do", "tarefa", "follow up", "followup"],
  deadline: ["deadline", "prazo"],
  lunch: ["lunch", "almoco"],
};

/**
 * The person to add the record to. Staff and the verified customer are told
 * when nobody has the email or phone; for a blind caller a contact is created
 * with it, so the answer does not reveal whether one existed.
 */
async function requirePerson(identity, args) {
  const found = await personToAnnotate(identity, args);
  if (!found.person && found.blind) {
    const { email, phone } = found.keys;
    const created = await pdPost("/api/v2/persons", {
      name: email || phone,
      ...(email ? { emails: [{ value: email, primary: true }] } : {}),
      ...(phone ? { phones: [{ value: phone, primary: true }] } : {}),
    });
    return { ...found, person: created.data };
  }
  if (!found.person) {
    throw toolError(
      "NOT_FOUND",
      "No Pipedrive contact has that email or phone. Create them first with " +
        "pipedrive_save_contact, or use pipedrive_create_lead for a sales question.",
    );
  }
  return found;
}

/**
 * The person's deal named by id or title; refuses a deal that is not theirs.
 * Only staff or the verified customer may name a deal: anyone else would learn
 * which deals the contact has.
 */
async function dealOf(person, args, visible) {
  const named = (args.deal_id !== undefined && args.deal_id !== "") || clean(args.deal);
  if (named && !visible) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. Only a verified customer's deals can be named. Leave the deal out; the team " +
        "will see the record on the contact.",
    );
  }
  if (args.deal_id !== undefined && args.deal_id !== "") {
    const deal = await getDeal(args.deal_id);
    if (deal.person_id !== person.id) {
      throw toolError("PRECONDITION", "NOT DONE. That deal does not belong to this contact.");
    }
    return deal;
  }
  if (!clean(args.deal)) return null;
  const deals = await listDeals(person.id, ["open", "won", "lost"]);
  const { match } = matchByName(deals, args.deal, (d) => d.title);
  if (!match) {
    throw toolError(
      "BAD_INPUT",
      `No single deal of this contact matches "${args.deal}". Leave the deal out, or pass deal_id.`,
      { details: { field: "deal" } },
    );
  }
  return match;
}

function pickType(types, wanted) {
  const keyOf = (t) => t.key_string;
  const asked = norm(wanted || "call");
  const synonym = Object.entries(TYPE_SYNONYMS).find(([, words]) => words.includes(asked))?.[0];
  const byKey = types.find((t) => keyOf(t) === (synonym || asked));
  if (byKey) return byKey;
  const { match } = matchByName(types, wanted || "call", (t) => t.name);
  if (match) return match;
  throw toolError(
    "BAD_INPUT",
    `No activity type matches "${wanted}". Types in this account: ${types.map((t) => t.name).join(", ")}.`,
    { details: { field: "type" } },
  );
}

function registerActivityTools(server) {
  server.tool(
    "pipedrive_add_note",
    "Add a note for the sales team to the customer's Pipedrive contact (found by email or " +
      "phone), optionally on one of their deals (deal_id or title) or a lead (lead_id): what " +
      "they asked, what was promised, new details they gave. Plain text; it is not shown to " +
      "the customer. Unless the customer is verified, the note is marked as unverified chat " +
      "input (and a contact is created when nobody has that email or phone).",
    {
      ...personArgs,
      ...dealArgs,
      lead_id: z
        .string()
        .optional()
        .describe("Pipedrive lead id (from pipedrive_create_lead) to attach to"),
      content: z.string().describe("The note, in plain text"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const content = clean(args.content);
      if (!content)
        throw toolError("BAD_INPUT", "Write the note's text.", { details: { field: "content" } });
      const { person, visible, blind } = await requirePerson(identity, args);
      const deal = await dealOf(person, args, visible);

      let leadId;
      if (clean(args.lead_id)) {
        let lead;
        try {
          lead = (await pdGet(`/api/v1/leads/${encodeURIComponent(args.lead_id.trim())}`))?.data;
        } catch (err) {
          if (!err.notFound) throw err;
        }
        if (!lead || lead.person_id !== person.id) {
          throw toolError("PRECONDITION", "NOT DONE. That lead does not belong to this contact.");
        }
        leadId = lead.id;
      }

      const created = await pdPost("/api/v1/notes", {
        content: toNoteHtml(blind ? labelUnverified(content) : content),
        person_id: person.id,
        ...(deal ? { deal_id: deal.id } : {}),
        ...(leadId ? { lead_id: leadId } : {}),
      });
      const where = visible ? person.name : "the customer's contact";
      return {
        noteId: created.data?.id,
        personId: visible ? person.id : undefined,
        ...(deal ? { dealId: deal.id } : {}),
        ...(leadId ? { leadId } : {}),
        summary:
          `Added the note to ${where}` +
          (deal ? ` and the deal "${deal.title}"` : "") +
          (leadId ? " and their lead" : "") +
          " in Pipedrive.",
      };
    }),
  );

  server.tool(
    "pipedrive_schedule_follow_up",
    "Schedule a follow-up activity for the sales team on the customer's Pipedrive contact " +
      "(found by email or phone), optionally on one of their deals: a call, email, meeting or " +
      'task with a subject and a due date ("tomorrow", "in 3 days", 2026-12-24; default ' +
      "tomorrow) and optional time. Times are read in time_zone (IANA, e.g. Europe/Lisbon; " +
      "default UTC). Assigned to the deal's owner, else the contact's owner. Unless the " +
      "customer is verified, the activity is marked as unverified chat input.",
    {
      ...personArgs,
      ...dealArgs,
      subject: z.string().describe('What to do, e.g. "Call Ana about the annual plan"'),
      type: z
        .string()
        .optional()
        .describe('Activity type: call, email, meeting, task… (default "call")'),
      due_date: z
        .string()
        .optional()
        .describe('Due date: "tomorrow", "in 3 days", 2026-12-24 or 24/12/2026 (default tomorrow)'),
      due_time: z
        .string()
        .optional()
        .describe('Due time, e.g. "15:30" or "3pm" (none = no set time)'),
      time_zone: z
        .string()
        .optional()
        .describe("IANA time zone the date and time are in, e.g. America/Sao_Paulo (default UTC)"),
      note: z.string().optional().describe("Context for whoever does the follow-up"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const subject = clean(args.subject);
      if (!subject)
        throw toolError("BAD_INPUT", "Say what the follow-up is for.", {
          details: { field: "subject" },
        });
      const due = parseDue({ date: args.due_date, time: args.due_time, timeZone: args.time_zone });
      const { person, visible, blind } = await requirePerson(identity, args);
      const [deal, types] = await Promise.all([dealOf(person, args, visible), activityTypes()]);
      const type = pickType(types, clean(args.type));
      const ownerId = deal?.owner_id ?? person.owner_id;

      const created = await pdPost("/api/v2/activities", {
        subject,
        type: type.key_string,
        due_date: due.dueDate,
        ...(due.dueTime ? { due_time: due.dueTime } : {}),
        ...(ownerId ? { owner_id: ownerId } : {}),
        ...(deal ? { deal_id: deal.id } : {}),
        ...(person.org_id ? { org_id: person.org_id } : {}),
        participants: [{ person_id: person.id, primary: true }],
        ...(blind
          ? { note: toNoteHtml(labelUnverified(clean(args.note) || subject)) }
          : clean(args.note)
            ? { note: toNoteHtml(args.note) }
            : {}),
      });
      const when = due.dueTime ? `${due.dueDate} ${due.dueTime} UTC` : due.dueDate;
      return {
        activityId: created.data?.id,
        type: type.name,
        dueDate: due.dueDate,
        ...(due.dueTime ? { dueTimeUtc: due.dueTime } : {}),
        readAs: due.readAs,
        ...(deal ? { dealId: deal.id } : {}),
        summary:
          `Scheduled ${type.name.toLowerCase()} "${subject}" for ${when}` +
          ` on ${visible ? person.name : "the customer's contact"}` +
          (deal ? ` (deal "${deal.title}")` : "") +
          (ownerId ? ", assigned to the account owner" : "") +
          ".",
      };
    }),
  );
}

module.exports = { registerActivityTools };
