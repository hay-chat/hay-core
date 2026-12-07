/**
 * Records for the team: "log what happened" and "have someone follow up".
 *
 *   attio_add_note     person (→ their deal) → POST /v2/notes
 *   attio_create_task  person (→ their deal) → POST /v2/tasks, linked to both,
 *                      assigned to the deal owner or the default owner
 *
 * Anyone may use them on the person the customer named: they only add records.
 * The answer shows the person's details only to staff or that verified customer.
 * For anyone else (a "blind" caller, lib/access.js) the answer is the same
 * whether or not a person has that email or phone: when none does, a person is
 * created with it, and the record is labelled as unverified chat input.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, matchByName, parseDeadline, phoneForWrite } = require("../lib/format");
const {
  identityOf,
  personToAnnotate,
  keysAsGiven,
  ownsKeys,
  labelUnverified,
} = require("../lib/access");
const {
  idOf,
  refIds,
  personName,
  createPerson,
  dealsOfPerson,
  getDeal,
  shapeDeal,
  defaultOwner,
  ownerOf,
} = require("../lib/attio");
const { attioPost } = require("../lib/client");

const TASK_MAX = 2000;
/** Short label on a task a blind caller asked for (tasks are capped at TASK_MAX). */
const TASK_LABEL = "[Unverified chat input] ";

const personArgs = {
  email: z.string().optional().describe("Customer's email address, e.g. ana@acme.com"),
  phone: z.string().optional().describe("Customer's phone number, any format"),
  phone_country: z
    .string()
    .optional()
    .describe("ISO country of a phone typed without +country code, e.g. BR"),
  record_id: z
    .string()
    .optional()
    .describe("Attio person record id (staff only), when an earlier tool returned it"),
};

const dealArgs = {
  deal_id: z.string().optional().describe("Attio deal record id to attach to"),
  deal: z.string().optional().describe("Name (or part of it) of the customer's deal to attach to"),
};

/**
 * The person to add the record to. Staff and the verified customer are told
 * when nobody has the email or phone; for a blind caller a person is created
 * with it, so the answer does not reveal whether one existed.
 */
async function requirePerson(identity, args) {
  // Checked before the lookup, so whether a phone needs its country does not
  // tell a blind caller if someone has it.
  const keys = keysAsGiven(args);
  const phoneValue = ownsKeys(identity, keys)
    ? undefined
    : phoneForWrite(keys.phone, args.phone_country);
  const found = await personToAnnotate(identity, args);
  if (!found.person && found.blind) {
    const person = await createPerson({ email: found.keys.email, phone: phoneValue });
    return { ...found, person };
  }
  if (!found.person) {
    throw toolError(
      "NOT_FOUND",
      "No Attio person has that email or phone. Create them first with attio_save_contact, " +
        "or use attio_add_to_list for a sales question.",
    );
  }
  return found;
}

/**
 * The person's deal named by id or name; refuses a deal that is not theirs.
 * Only staff or the verified customer may name a deal: anyone else would learn
 * which deals the person has.
 */
async function dealOf(person, args, visible) {
  const named = clean(args.deal_id) || clean(args.deal);
  if (!named) return null;
  if (!visible) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. Only a verified customer's deals can be named. Leave the deal out; the team " +
        "will see the record on the person.",
    );
  }
  if (clean(args.deal_id)) {
    const deal = await getDeal(clean(args.deal_id));
    if (!refIds(deal, "associated_people").includes(idOf(person))) {
      throw toolError("PRECONDITION", "NOT DONE. That deal is not linked to this person.");
    }
    return deal;
  }
  const { deals } = await dealsOfPerson(idOf(person));
  const { match } = matchByName(deals, args.deal, (d) => shapeDeal(d).name);
  if (!match) {
    throw toolError(
      "BAD_INPUT",
      `No single deal of this person matches "${args.deal}". Leave the deal out, or pass deal_id.`,
      { details: { field: "deal" } },
    );
  }
  return match;
}

/** A note title from its first line. */
function titleFrom(content) {
  const line = content.split("\n")[0].trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function registerRecordTools(server) {
  server.tool(
    "attio_add_note",
    "Add a note for the team in Attio on the customer's person record (found by email or " +
      "phone), or on one of their deals (deal_id or name): what they asked, what was " +
      "promised, new details they gave. Plain text; not shown to the customer.",
    {
      ...personArgs,
      ...dealArgs,
      title: z.string().optional().describe("Note title (default: the note's first line)"),
      content: z.string().describe("The note, in plain text"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const content = clean(args.content);
      if (!content) {
        throw toolError("BAD_INPUT", "Write the note's text.", { details: { field: "content" } });
      }
      const { person, visible, blind } = await requirePerson(identity, args);
      const deal = await dealOf(person, args, visible);

      const created = await attioPost("/v2/notes", {
        data: {
          parent_object: deal ? "deals" : "people",
          parent_record_id: idOf(deal || person),
          title: clean(args.title) || titleFrom(content),
          format: "plaintext",
          content: blind ? labelUnverified(content) : content,
        },
      });
      const where = visible ? personName(person) || "the person" : "the customer's record";
      return {
        noteId: created?.data?.id?.note_id,
        ...(visible ? { personId: idOf(person) } : {}),
        ...(deal ? { dealId: idOf(deal) } : {}),
        summary: deal
          ? `Added the note to the deal "${shapeDeal(deal).name}" in Attio.`
          : `Added the note to ${where} in Attio.`,
      };
    }),
  );

  server.tool(
    "attio_create_task",
    "Create a follow-up task for the team in Attio, linked to the customer's person record " +
      "(found by email or phone) and optionally one of their deals: what to do, and an " +
      'optional deadline ("tomorrow", "in 3 days", 2026-12-24) and time, read in time_zone ' +
      "(IANA, e.g. Europe/Lisbon; default UTC). Assigned to the deal's owner, else the default " +
      "owner.",
    {
      ...personArgs,
      ...dealArgs,
      content: z
        .string()
        .describe('What to do, e.g. "Call Ana about the annual plan" (max 1976 characters)'),
      due_date: z
        .string()
        .optional()
        .describe(
          'Deadline: "tomorrow", "in 3 days", 2026-12-24 or 24/12/2026 (none = no deadline)',
        ),
      due_time: z.string().optional().describe('Deadline time, e.g. "15:30" or "3pm"'),
      time_zone: z
        .string()
        .optional()
        .describe("IANA time zone the date and time are in, e.g. America/Sao_Paulo (default UTC)"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const content = clean(args.content);
      if (!content) {
        throw toolError("BAD_INPUT", "Say what the task is.", { details: { field: "content" } });
      }
      if (content.length > TASK_MAX - TASK_LABEL.length) {
        throw toolError(
          "BAD_INPUT",
          `Keep the task under ${TASK_MAX - TASK_LABEL.length} characters; put details in a note.`,
          {
            details: { field: "content" },
          },
        );
      }
      const due = parseDeadline({
        date: args.due_date,
        time: args.due_time,
        timeZone: args.time_zone,
      });
      const { person, visible, blind } = await requirePerson(identity, args);
      const deal = await dealOf(person, args, visible);
      const assignee = (deal && ownerOf(deal)) || (await defaultOwner());

      const created = await attioPost("/v2/tasks", {
        data: {
          content: blind ? TASK_LABEL + content : content,
          format: "plaintext",
          deadline_at: due.deadlineAt,
          is_completed: false,
          linked_records: [
            { target_object: "people", target_record_id: idOf(person) },
            ...(deal ? [{ target_object: "deals", target_record_id: idOf(deal) }] : []),
          ],
          assignees: assignee ? [assignee] : [],
        },
      });
      return {
        taskId: created?.data?.id?.task_id,
        deadline: due.deadlineAt,
        readAs: due.readAs,
        ...(deal ? { dealId: idOf(deal) } : {}),
        assigned: Boolean(assignee),
        summary:
          `Created the task "${content}"` +
          (due.deadlineAt ? ` due ${due.readAs}` : "") +
          ` on ${visible ? personName(person) || "the person" : "the customer's record"}` +
          (deal ? ` (deal "${shapeDeal(deal).name}")` : "") +
          (assignee ? "" : ", unassigned (no default owner is set)") +
          ".",
      };
    }),
  );
}

module.exports = { registerRecordTools };
