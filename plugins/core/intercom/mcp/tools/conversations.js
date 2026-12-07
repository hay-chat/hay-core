/**
 * Conversation tools: the steps of a hand-off and of working an Intercom conversation.
 *
 *   intercom_get_conversation          GET /conversations/{id}?display_as=plaintext
 *   intercom_hand_off_to_team          POST /contacts/search (→ POST /contacts) → POST /conversations
 *                                      → POST /conversations/{id}/reply (note) → /parts (assignment) → /tags
 *   intercom_add_note                  POST /conversations/{id}/reply  message_type=note
 *   intercom_reply_to_customer         POST /conversations/{id}/reply  message_type=comment
 *   intercom_assign_conversation       POST /conversations/{id}/parts  message_type=assignment
 *   intercom_tag_conversation          GET /tags (+ POST /tags) → POST /conversations/{id}/tags
 *   intercom_set_conversation_status   POST /conversations/{id}/parts  message_type=close|snoozed|open
 *   intercom_list_teams                GET /teams + GET /admins
 *
 * Every write acts as the teammate who connected Intercom (GET /me): Intercom
 * requires an admin_id, and that is who the team sees as the author.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor } = require("@hay/plugin-sdk/identity");
const { handle, textToNoteHtml, isoTime, truncate } = require("../lib/format");
const { intercom } = require("../lib/client");
const {
  HAY_HANDOFF_TAG,
  UNVERIFIED_TAG,
  currentAdmin,
  listTeams,
  listAdmins,
  cleanEmail,
  cleanPhone,
  searchContacts,
  byBestMatch,
  parseConversationId,
  getConversation,
  assertCanTouchConversation,
  resolveAssignee,
  resolveTags,
  tagConversation,
  nameLookups,
  statusSentence,
  shapeConversation,
} = require("../lib/intercom");

const MAX_NOTE_CHARS = 20000;
const MAX_REPLY_CHARS = 5000;
const MAX_SNOOZE_DAYS = 90;

const conversationIdSchema = z
  .string()
  .describe("Intercom conversation id, e.g. 215467893 (from intercom_find_customer).");

function requiredText(value, what, max) {
  const text = String(value || "").trim();
  if (!text) throw toolError("BAD_INPUT", `The ${what} is empty.`);
  if (text.length > max) {
    throw toolError(
      "BAD_INPUT",
      `The ${what} is too long (${text.length} characters, max ${max}).`,
    );
  }
  return text;
}

function splitTags(value) {
  if (Array.isArray(value)) return value.map(String);
  return String(value || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Load the conversation and refuse unless this caller may act on it. */
async function conversationFor(rawId, extra) {
  const id = parseConversationId(rawId);
  const conversation = await getConversation(id);
  await assertCanTouchConversation(callerIdentity(extra), conversation);
  return { id, conversation };
}

async function addNote(conversationId, text, adminId) {
  return intercom("POST", `/conversations/${conversationId}/reply`, {
    body: { message_type: "note", type: "admin", admin_id: adminId, body: textToNoteHtml(text) },
  });
}

async function assign(conversationId, assignee, adminId) {
  return intercom("POST", `/conversations/${conversationId}/parts`, {
    body: {
      message_type: "assignment",
      type: assignee.type,
      admin_id: adminId,
      assignee_id: assignee.id,
    },
  });
}

/**
 * The contact to hand off as: the best existing match, or a new lead. For a
 * caller nobody verified (`newLead`) always a new lead, so the opening message
 * is never posted as an existing customer's own words.
 */
async function handoffContact({ email, phone, name }, { newLead = false } = {}) {
  if (!newLead) {
    const matches = (await searchContacts(email ? { email } : { phone })).sort(byBestMatch);
    if (matches.length) return { contact: matches[0], created: false };
  }
  // TODO(verify): Intercom accepts a lead whose email an existing user already has.
  const contact = await intercom("POST", "/contacts", {
    body: {
      role: "lead",
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      ...(name ? { name } : {}),
    },
  });
  return { contact, created: true };
}

/** "2026-12-08T09:00" (no offset → UTC) or a number of hours → Unix seconds. */
function snoozeUntil({ until, hours }, now = Date.now()) {
  let at;
  if (hours !== undefined && hours !== null && hours !== "") {
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0)
      throw toolError("BAD_INPUT", "snooze_hours must be above 0.");
    at = now + h * 3600 * 1000;
  } else if (until) {
    const text = String(until).trim();
    const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(text);
    at = Date.parse(hasZone || !/T|\d:\d/.test(text) ? text : `${text}Z`);
    if (Number.isNaN(at)) {
      throw toolError(
        "BAD_INPUT",
        `"${until}" is not a date. Use ISO 8601, e.g. 2026-12-08T09:00:00Z.`,
      );
    }
  } else {
    throw toolError("BAD_INPUT", "Say until when to snooze: snooze_until or snooze_hours.");
  }
  if (at <= now) throw toolError("BAD_INPUT", "The snooze time is in the past.");
  if (at > now + MAX_SNOOZE_DAYS * 86400 * 1000) {
    throw toolError("BAD_INPUT", `Snooze for at most ${MAX_SNOOZE_DAYS} days.`);
  }
  return Math.floor(at / 1000);
}

const STATUS_SYNONYMS = {
  close: "close",
  closed: "close",
  resolve: "close",
  resolved: "close",
  done: "close",
  snooze: "snooze",
  snoozed: "snooze",
  pause: "snooze",
  later: "snooze",
  open: "reopen",
  reopen: "reopen",
  reopened: "reopen",
};

function registerConversationTools(server) {
  server.tool(
    "intercom_get_conversation",
    "Read one Intercom conversation: status, who it is assigned to, tags, ticket state and " +
      "its latest messages (oldest first, plain text). Internal notes are included only for " +
      "staff. Runs only for a conversation the verified customer is part of, or for staff.",
    { conversation_id: conversationIdSchema },
    handle(async ({ conversation_id: rawId }, extra) => {
      const { conversation } = await conversationFor(rawId, extra);
      const identity = callerIdentity(extra);
      const shaped = shapeConversation(conversation, await nameLookups(), {
        includeNotes: identity.trust === "staff",
      });
      const assigned = [shaped.assignedTo?.team, shaped.assignedTo?.teammate].filter(Boolean);
      return {
        conversation: shaped,
        summary:
          `Conversation ${shaped.id} is ${shaped.status}` +
          (assigned.length ? `, assigned to ${assigned.join(" / ")}` : ", unassigned") +
          (shaped.waitingSince ? `, waiting for a reply since ${shaped.waitingSince}` : "") +
          ".",
      };
    }),
  );

  server.tool(
    "intercom_hand_off_to_team",
    "Hand the customer over to the human team in Intercom: opens a new Intercom conversation " +
      "from the customer (creating them as a lead if Intercom does not know them), adds an " +
      "internal note with your summary for the team, assigns it to a team (or the configured " +
      "hand-off team) and tags it hay_chat_handoff. The team replies to the customer from " +
      "Intercom. Check intercom_find_customer first: if the customer already has an open " +
      "conversation, add a note to it instead of opening a second one. When the customer is " +
      `not verified, it is opened from a new lead and tagged ${UNVERIFIED_TAG}.`,
    {
      email: z
        .string()
        .optional()
        .describe("The customer's email (preferred), e.g. ana@example.com."),
      phone: z.string().optional().describe("The customer's phone, if there is no email."),
      name: z
        .string()
        .optional()
        .describe("The customer's name, used if Intercom does not know them."),
      customer_message: z
        .string()
        .describe(
          "What the customer needs, in their own words and language, one or two sentences. " +
            "This opens the conversation, so it reads as written by the customer.",
        ),
      summary: z
        .string()
        .describe(
          "Internal note for the team: what the customer asked, what you already checked or " +
            "told them, and what is left to do. Include the relevant part of the chat.",
        ),
      team: z
        .string()
        .optional()
        .describe(
          "Team (or teammate) to assign to, by name. Default: the configured hand-off team.",
        ),
      tags: z
        .string()
        .optional()
        .describe(
          'Extra tags, comma-separated, e.g. "refund, vip". hay_chat_handoff is always added.',
        ),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const asked = { email: cleanEmail(args.email), phone: cleanPhone(args.phone) };
      if (!asked.email && !asked.phone) {
        throw toolError(
          "BAD_INPUT",
          "Ask the customer for their email (or phone) so the team can reach them.",
        );
      }
      // A verified customer can only hand off as themselves.
      if (identity.trust === "verified") lookupFor(identity, asked);
      // Nobody vouched for the email/phone typed here: never write as the
      // existing contact who owns it, and tell the team.
      const unverified = identity.trust === "none";
      const customerMessage = requiredText(
        args.customer_message,
        "customer message",
        MAX_REPLY_CHARS,
      );
      const summary = requiredText(args.summary, "summary", MAX_NOTE_CHARS);

      // Resolve everything that can fail on input before writing anything.
      const teamName = (args.team || process.env.INTERCOM_HANDOFF_TEAM || "").trim();
      const [admin, assignee] = await Promise.all([
        currentAdmin(),
        teamName ? resolveAssignee(teamName) : null,
      ]);

      const { contact, created } = await handoffContact(
        { ...asked, name: args.name?.trim() },
        { newLead: unverified },
      );
      const opened = await intercom("POST", "/conversations", {
        body: {
          from: { type: contact.role === "user" ? "user" : "lead", id: contact.id },
          body: customerMessage,
        },
      });
      const conversationId = String(opened?.conversation_id || "");
      if (!conversationId) {
        throw toolError(
          "OUTCOME_UNKNOWN",
          "Intercom accepted the message but did not return the conversation. Check the " +
            `customer's conversations with intercom_find_customer before trying again.`,
        );
      }

      // The conversation exists now: report what else failed instead of failing,
      // so the agent does not open a second one.
      const warnings = [];
      const attempt = async (what, fn) => {
        try {
          await fn();
          return true;
        } catch (err) {
          warnings.push(`${what}: ${err?.message || String(err)}`);
          return false;
        }
      };
      const note = unverified
        ? "Identity not verified: Hay.chat could not confirm that the person in the chat owns " +
          "this email/phone, so this conversation is from a new lead. Check before sharing " +
          `account details.\n\n${summary}`
        : summary;
      await attempt("internal note", () => addNote(conversationId, note, admin.id));
      const assigned = assignee
        ? await attempt("assignment", () => assign(conversationId, assignee, admin.id))
        : false;
      await attempt("tags", async () =>
        tagConversation(
          conversationId,
          await resolveTags([
            HAY_HANDOFF_TAG,
            ...(unverified ? [UNVERIFIED_TAG] : []),
            ...splitTags(args.tags),
          ]),
          admin.id,
        ),
      );

      return {
        conversationId,
        contactId: contact.id,
        createdContact: created,
        identityVerified: !unverified,
        ...(assigned ? { assignedTo: `${assignee.name} (${assignee.type})` } : {}),
        ...(warnings.length ? { warnings } : {}),
        summary:
          `Handed off to ${assigned ? assignee.name : "the team"} in Intercom (conversation ` +
          `${conversationId}). The team will reply to ${asked.email || asked.phone} from Intercom.`,
      };
    }),
  );

  server.tool(
    "intercom_add_note",
    "Add an internal note to an Intercom conversation. Only the team sees it, never the " +
      "customer. Use it to pass on what you learned or did in this chat.",
    {
      conversation_id: conversationIdSchema,
      note: z.string().describe("The note for the team, plain text. Line breaks are kept."),
    },
    handle(async ({ conversation_id: rawId, note }, extra) => {
      const text = requiredText(note, "note", MAX_NOTE_CHARS);
      const { id } = await conversationFor(rawId, extra);
      const admin = await currentAdmin();
      await addNote(id, text, admin.id);
      return { conversationId: id, summary: `Added an internal note to conversation ${id}.` };
    }),
  );

  server.tool(
    "intercom_reply_to_customer",
    "Send a reply to the customer in an existing Intercom conversation, as the connected " +
      "teammate. The customer receives it in the Intercom Messenger or by email. Use it only " +
      "when the playbook says to answer in Intercom; for team-only information use " +
      "intercom_add_note.",
    {
      conversation_id: conversationIdSchema,
      message: z.string().describe("The reply, plain text, in the customer's language."),
    },
    handle(async ({ conversation_id: rawId, message }, extra) => {
      const text = requiredText(message, "message", MAX_REPLY_CHARS);
      const { id, conversation } = await conversationFor(rawId, extra);
      const admin = await currentAdmin();
      await intercom("POST", `/conversations/${id}/reply`, {
        body: {
          message_type: "comment",
          type: "admin",
          admin_id: admin.id,
          body: textToNoteHtml(text),
        },
      });
      return {
        conversationId: id,
        summary:
          `Replied to the customer in conversation ${id}` +
          (conversation.state === "open" ? "." : " (replying reopens it)."),
      };
    }),
  );

  server.tool(
    "intercom_assign_conversation",
    "Assign an Intercom conversation to a team or a teammate, by name (or teammate email). " +
      "Optionally leave an internal note saying why. Call intercom_list_teams to see the names.",
    {
      conversation_id: conversationIdSchema,
      assignee: z.string().describe('Team or teammate name, e.g. "Billing" or "Maria Silva".'),
      note: z.string().optional().describe("Optional internal note for the new assignee."),
    },
    handle(async ({ conversation_id: rawId, assignee: query, note }, extra) => {
      const noteText = note && note.trim() ? requiredText(note, "note", MAX_NOTE_CHARS) : null;
      const { id } = await conversationFor(rawId, extra);
      const [admin, assignee] = await Promise.all([currentAdmin(), resolveAssignee(query)]);
      await assign(id, assignee, admin.id);
      if (noteText) await addNote(id, noteText, admin.id);
      return {
        conversationId: id,
        assignedTo: { type: assignee.type, name: assignee.name },
        summary: `Assigned conversation ${id} to ${assignee.name}.`,
      };
    }),
  );

  server.tool(
    "intercom_tag_conversation",
    "Tag an Intercom conversation (e.g. refund, bug, vip) so the team can find and report on " +
      "it. Existing tags are matched by name, ignoring case; a new name creates the tag.",
    {
      conversation_id: conversationIdSchema,
      tags: z.string().describe('Tags, comma-separated, e.g. "refund, damaged item".'),
    },
    handle(async ({ conversation_id: rawId, tags: rawTags }, extra) => {
      const names = splitTags(rawTags);
      if (!names.length) throw toolError("BAD_INPUT", "Give at least one tag.");
      const { id } = await conversationFor(rawId, extra);
      const [admin, tags] = await Promise.all([currentAdmin(), resolveTags(names)]);
      await tagConversation(id, tags, admin.id);
      const list = tags.map((t) => t.name);
      return {
        conversationId: id,
        tags: list,
        summary: `Tagged conversation ${id}: ${list.join(", ")}.`,
      };
    }),
  );

  server.tool(
    "intercom_set_conversation_status",
    "Close, snooze or reopen an Intercom conversation. Close when the customer's issue is " +
      "solved (optionally with a closing message to the customer); snooze until a time when " +
      "waiting on something (it reopens then); reopen a closed one.",
    {
      conversation_id: conversationIdSchema,
      status: z.string().describe('"close", "snooze" or "reopen".'),
      snooze_until: z
        .string()
        .optional()
        .describe("For snooze: ISO 8601 time, e.g. 2026-12-08T09:00:00Z (no offset = UTC)."),
      snooze_hours: z.number().optional().describe("For snooze: hours from now, e.g. 24."),
      message: z
        .string()
        .optional()
        .describe("For close: an optional closing message the customer receives."),
    },
    handle(async (args, extra) => {
      const action =
        STATUS_SYNONYMS[
          String(args.status || "")
            .trim()
            .toLowerCase()
        ];
      if (!action) throw toolError("BAD_INPUT", 'status must be "close", "snooze" or "reopen".');
      const snoozedUntil =
        action === "snooze"
          ? snoozeUntil({ until: args.snooze_until, hours: args.snooze_hours })
          : null;
      const message =
        action === "close" && args.message && args.message.trim()
          ? requiredText(args.message, "message", MAX_REPLY_CHARS)
          : null;

      const { id, conversation } = await conversationFor(args.conversation_id, extra);
      const current = statusSentence(conversation);
      if (action === "close" && conversation.state === "closed") {
        return {
          conversationId: id,
          status: "closed",
          summary: `Conversation ${id} is already closed.`,
        };
      }
      if (action === "reopen" && conversation.state === "open") {
        return {
          conversationId: id,
          status: "open",
          summary: `Conversation ${id} is already open.`,
        };
      }

      const admin = await currentAdmin();
      const body =
        action === "close"
          ? {
              message_type: "close",
              type: "admin",
              admin_id: admin.id,
              ...(message ? { body: message } : {}),
            }
          : action === "snooze"
            ? { message_type: "snoozed", admin_id: admin.id, snoozed_until: snoozedUntil }
            : { message_type: "open", admin_id: admin.id };
      await intercom("POST", `/conversations/${id}/parts`, { body });

      const status = action === "close" ? "closed" : action === "snooze" ? "snoozed" : "open";
      return {
        conversationId: id,
        status,
        previousStatus: current,
        ...(snoozedUntil ? { snoozedUntil: isoTime(snoozedUntil) } : {}),
        summary:
          action === "snooze"
            ? `Snoozed conversation ${id} until ${isoTime(snoozedUntil)} (UTC); it reopens then.`
            : `Conversation ${id} is now ${status}.`,
      };
    }),
  );

  server.tool(
    "intercom_list_teams",
    "List the Intercom teams and teammates conversations can be assigned to, with who is away.",
    {},
    handle(async () => {
      const [teams, admins] = await Promise.all([listTeams(), listAdmins()]);
      const adminName = new Map(admins.map((a) => [String(a.id), a.name]));
      const shapedTeams = teams.map((t) => ({
        name: t.name,
        members: (t.admin_ids || []).map((id) => adminName.get(String(id))).filter(Boolean),
      }));
      const teammates = admins
        .filter((a) => a.has_inbox_seat !== false)
        .map((a) => ({ name: a.name, ...(a.away_mode_enabled ? { away: true } : {}) }));
      return {
        teams: shapedTeams,
        teammates,
        summary:
          `${shapedTeams.length} team${shapedTeams.length === 1 ? "" : "s"}` +
          (shapedTeams.length
            ? `: ${truncate(shapedTeams.map((t) => t.name).join(", "), 300)}`
            : "") +
          `; ${teammates.length} teammate${teammates.length === 1 ? "" : "s"} with an inbox seat.`,
      };
    }),
  );
}

module.exports = { registerConversationTools, snoozeUntil };
