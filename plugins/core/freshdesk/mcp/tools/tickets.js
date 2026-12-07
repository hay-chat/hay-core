/**
 * Ticket tools — the hand-off and follow-up steps of a support playbook.
 *
 *   freshdesk_get_ticket         GET ticket (+requester) → GET conversations
 *   freshdesk_create_ticket      (GET groups) → POST ticket
 *   freshdesk_add_note           GET ticket → POST note (private)
 *   freshdesk_reply_to_ticket    GET ticket → POST reply (emails the customer)
 *   freshdesk_assign_ticket      GET ticket → resolve agent/group → PUT ticket
 *   freshdesk_update_ticket      GET ticket → PUT ticket (status, priority, tags merged)
 *
 * Every tool that opens or changes an existing ticket checks the caller first,
 * before anything is returned or written. Reading the thread, replying,
 * assigning and changing status/priority/tags need staff or the verified
 * requester (ticket numbers are sequential and an email is easy to know); a
 * private note also accepts the requester's email/phone typed by the customer.
 *
 * A ticket opened for a customer nobody verified is tagged UNVERIFIED_TAG and
 * says so in a private note; the customer-visible description is a neutral
 * line, never model-written text posted as the requester's own words.
 *
 * Docs: https://developers.freshdesk.com/api/#tickets, #conversations
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const { fdApi } = require("../lib/client");
const { handle, textToHtml } = require("../lib/format");
const {
  HAY_TICKET_TAG,
  UNVERIFIED_TAG,
  SOURCE_CHAT,
  parseStatus,
  parsePriority,
  statusName,
  priorityName,
  splitTags,
  loadTicket,
  loadOwnTicket,
  latestConversations,
  resolveAgent,
  resolveGroup,
  htmlToText,
  truncate,
} = require("../lib/freshdesk");

const EMAIL_HINT =
  "Email the customer gave you, matched against the ticket's requester. Not needed for a " +
  "verified customer.";
const PHONE_HINT =
  "Phone the customer gave you, matched against the ticket's requester. Not needed for a " +
  "verified customer.";

const ticketId = z.union([z.string(), z.number()]).describe("The ticket number, e.g. 123 or #123.");

/** The ticket id + the requester's email/phone the customer gave (for the note's access check). */
const ticketRef = {
  ticket_id: ticketId,
  email: z.string().optional().describe(EMAIL_HINT),
  phone: z.string().optional().describe(PHONE_HINT),
};

/** The customer-visible description of a ticket Hay.chat opens; the details go in a private note. */
const NEUTRAL_DESCRIPTION =
  "Hay.chat opened this request from a chat conversation. Our team will reply here.";

/** Refused for anyone but staff: removing tags can undo the team's own triage. */
const STAFF_ONLY_REMOVE_TAGS =
  "Tags can only be added from a customer conversation, not removed. Leave remove_tags out.";

const given = ({ email, phone }) => ({
  email: email?.trim() || undefined,
  phone: phone?.trim() || undefined,
});

function registerTicketTools(server) {
  server.tool(
    "freshdesk_get_ticket",
    "Open a Freshdesk ticket by number: subject, status, priority, assignment, tags, the " +
      "customer's original message and the latest public replies (private notes are left out). " +
      "Only the verified customer's own tickets. Use it when a customer asks about the status " +
      "of a request.",
    { ticket_id: ticketId },
    handle(async (args, extra) => {
      const ticket = await loadOwnTicket(args.ticket_id, callerIdentity(extra));
      const { latest: entries, privateNotes } = await latestConversations(ticket.id);
      const latest = entries.map((c) => ({
        from: c.incoming ? "customer" : "team",
        at: c.created_at,
        text: truncate(c.body_text ?? htmlToText(c.body), 1500),
      }));
      return {
        ticket: {
          id: ticket.id,
          subject: ticket.subject ?? null,
          status: statusName(ticket.status),
          priority: priorityName(ticket.priority),
          type: ticket.type ?? null,
          tags: ticket.tags ?? [],
          assignedAgentId: ticket.responder_id ?? null,
          groupId: ticket.group_id ?? null,
          createdAt: ticket.created_at ?? null,
          updatedAt: ticket.updated_at ?? null,
          dueBy: ticket.due_by ?? null,
          requester: { name: ticket.requester?.name ?? null },
          description: truncate(ticket.description_text ?? htmlToText(ticket.description), 2000),
        },
        latestPublicMessages: latest,
        privateNotes,
        summary:
          `Ticket #${ticket.id} "${ticket.subject ?? ""}" is ${statusName(ticket.status)} ` +
          `(${priorityName(ticket.priority)} priority)` +
          (ticket.responder_id ? ", assigned to an agent." : ", not assigned to an agent yet."),
      };
    }),
  );

  server.tool(
    "freshdesk_create_ticket",
    "Open a Freshdesk ticket so the team can take over: a subject, a summary of what the " +
      "customer needs (written for the team), and how to reach the customer (email, or phone " +
      "with a name). Optionally the transcript, a priority, a group and tags. The summary and " +
      "transcript go in a private note; the customer only sees a neutral line. The ticket is " +
      `tagged "${HAY_TICKET_TAG}", and "${UNVERIFIED_TAG}" when the customer is not verified. ` +
      "Returns the ticket number to give the customer.",
    {
      subject: z.string().describe("One line, e.g. 'Refund for damaged mug, order #1001'."),
      summary: z
        .string()
        .describe("What the customer needs and what was already tried, written for the team."),
      email: z.string().optional().describe("The customer's email (preferred)."),
      phone: z.string().optional().describe("The customer's phone, when there is no email."),
      name: z.string().optional().describe("The customer's name. Required with a phone only."),
      transcript: z
        .string()
        .optional()
        .describe("The conversation so far, one 'Name: text' line per message."),
      priority: z.string().optional().describe("low, medium (default), high or urgent."),
      group: z
        .string()
        .optional()
        .describe("Team to route to, by name or id, e.g. 'Billing'. Leave out for the default."),
      tags: z
        .union([z.array(z.string()), z.string()])
        .optional()
        .describe("Extra tags, e.g. ['refund', 'vip']."),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const subject = args.subject.trim();
      const summary = args.summary.trim();
      if (!subject || !summary) {
        throw toolError("BAD_INPUT", "Give a subject and a summary of what the customer needs.");
      }

      // A verified customer can only open a ticket as themselves.
      let email = args.email?.trim() || undefined;
      let phone = args.phone?.trim() || undefined;
      if (identity.trust === "verified") {
        if (
          (email && !sameEmail(email, identity.email)) ||
          (phone && !samePhone(phone, identity.phone))
        ) {
          throw toolError(
            "PRECONDITION",
            "A ticket can only be opened for the verified customer in this conversation.",
          );
        }
        email = email || identity.email || undefined;
        phone = phone || identity.phone || undefined;
      }
      if (!email && !phone) {
        throw toolError(
          "BAD_INPUT",
          "Ask the customer for an email (or a phone number) so the team can reach them.",
        );
      }
      const name = args.name?.trim() || undefined;
      if (!email && !name) {
        throw toolError("BAD_INPUT", "Freshdesk needs the customer's name with a phone number.");
      }

      // Nobody verified who typed this email/phone: Freshdesk files the ticket
      // under that contact, so the team must see it was not confirmed.
      const unverified = identity.trust === "none";
      const ticket = {
        subject: subject.slice(0, 255),
        description: textToHtml(NEUTRAL_DESCRIPTION),
        status: 2,
        priority: args.priority ? parsePriority(args.priority) : 2,
        source: SOURCE_CHAT,
        tags: splitTags([
          HAY_TICKET_TAG,
          ...(unverified ? [UNVERIFIED_TAG] : []),
          ...splitTags(args.tags ?? []),
        ]),
      };
      if (email) ticket.email = email.toLowerCase();
      if (phone) ticket.phone = phone;
      if (name) ticket.name = name;
      if (args.group) ticket.group_id = (await resolveGroup(args.group)).id;

      const created = await fdApi("POST", "/tickets", { body: ticket });
      const note = [
        unverified
          ? "Identity not verified: Hay.chat could not confirm that the person in the chat owns " +
            "this email/phone. Check before sharing account details."
          : null,
        summary,
        args.transcript?.trim() ? `--- Conversation ---\n${args.transcript.trim()}` : null,
      ]
        .filter(Boolean)
        .join("\n\n");
      // The ticket exists from here on: a failed note is reported, never retried as a new ticket.
      let noteAdded = true;
      try {
        await fdApi("POST", `/tickets/${created.id}/notes`, {
          body: { body: textToHtml(note), private: true },
        });
      } catch {
        noteAdded = false;
      }
      return {
        created: true,
        ticketId: created.id,
        status: statusName(created.status),
        priority: priorityName(created.priority),
        identityVerified: !unverified,
        noteAdded,
        summary:
          `Opened ticket #${created.id}. The team will follow up` +
          (email ? ` by email at ${email}.` : ` by phone at ${phone}.`) +
          (noteAdded
            ? ""
            : " The summary could not be saved as a note; add it with freshdesk_add_note."),
      };
    }),
  );

  server.tool(
    "freshdesk_add_note",
    "Add a private note to a Freshdesk ticket. Only the team sees it; the customer is not " +
      "emailed. Use it to hand context to the agent who picks the ticket up.",
    {
      ...ticketRef,
      note: z.string().describe("The note for the team, e.g. 'Customer confirmed the address'."),
    },
    handle(async (args, extra) => {
      const note = args.note.trim();
      if (!note) throw toolError("BAD_INPUT", "The note is empty.");
      const ticket = await loadTicket(args.ticket_id, callerIdentity(extra), given(args));
      const created = await fdApi("POST", `/tickets/${ticket.id}/notes`, {
        body: { body: textToHtml(note), private: true },
      });
      return {
        added: true,
        ticketId: ticket.id,
        noteId: created?.id ?? null,
        summary: `Added a private note to ticket #${ticket.id}.`,
      };
    }),
  );

  server.tool(
    "freshdesk_reply_to_ticket",
    "Send a public reply on a Freshdesk ticket. Freshdesk emails it to the customer and it " +
      "shows in the ticket history. Write it as the message the customer will read. Only on " +
      "the verified customer's own tickets.",
    {
      ticket_id: ticketId,
      message: z.string().describe("The reply the customer will receive."),
    },
    handle(async (args, extra) => {
      const message = args.message.trim();
      if (!message) throw toolError("BAD_INPUT", "The reply is empty.");
      const ticket = await loadOwnTicket(args.ticket_id, callerIdentity(extra));
      const created = await fdApi("POST", `/tickets/${ticket.id}/reply`, {
        body: { body: textToHtml(message) },
      });
      return {
        sent: true,
        ticketId: ticket.id,
        replyId: created?.id ?? null,
        summary: `Replied on ticket #${ticket.id}; Freshdesk emails it to the customer.`,
      };
    }),
  );

  server.tool(
    "freshdesk_assign_ticket",
    "Assign a Freshdesk ticket to an agent and/or a group (team). Agents by email, name or id; " +
      "groups by name or id, matched leniently. When a name matches several, returns the " +
      "candidates to ask about. Only on the verified customer's own tickets.",
    {
      ticket_id: ticketId,
      agent: z
        .string()
        .optional()
        .describe("Agent's email, name or id, e.g. 'maria@acme.com' or 'Maria'."),
      group: z.string().optional().describe("Group name or id, e.g. 'Billing'."),
    },
    handle(async (args, extra) => {
      if (!args.agent?.trim() && !args.group?.trim()) {
        throw toolError("BAD_INPUT", "Say which agent or group to assign the ticket to.");
      }
      const ticket = await loadOwnTicket(args.ticket_id, callerIdentity(extra));
      const [agent, group] = await Promise.all([
        args.agent?.trim() ? resolveAgent(args.agent) : null,
        args.group?.trim() ? resolveGroup(args.group) : null,
      ]);
      const change = {};
      if (agent) change.responder_id = agent.id;
      if (group) change.group_id = group.id;
      await fdApi("PUT", `/tickets/${ticket.id}`, { body: change });
      const to = [
        agent ? agent.contact?.name || `agent ${agent.id}` : null,
        group ? `the ${group.name} group` : null,
      ]
        .filter(Boolean)
        .join(" in ");
      return {
        assigned: true,
        ticketId: ticket.id,
        agentId: agent?.id ?? ticket.responder_id ?? null,
        groupId: group?.id ?? ticket.group_id ?? null,
        summary: `Assigned ticket #${ticket.id} to ${to}.`,
      };
    }),
  );

  server.tool(
    "freshdesk_update_ticket",
    "Change a Freshdesk ticket's status (open, pending, resolved, closed), priority (low, " +
      "medium, high, urgent) and tags. Tags are added to or removed from the ones already on " +
      "the ticket, never replaced. Only on the verified customer's own tickets; removing tags " +
      "is for the team only.",
    {
      ticket_id: ticketId,
      status: z.string().optional().describe("open, pending, resolved or closed."),
      priority: z.string().optional().describe("low, medium, high or urgent."),
      add_tags: z
        .union([z.array(z.string()), z.string()])
        .optional()
        .describe("Tags to add, e.g. ['refund']."),
      remove_tags: z
        .union([z.array(z.string()), z.string()])
        .optional()
        .describe("Tags to remove. Team only (dashboard); refused in a customer conversation."),
    },
    handle(async (args, extra) => {
      const status = args.status?.trim() ? parseStatus(args.status) : undefined;
      const priority = args.priority?.trim() ? parsePriority(args.priority) : undefined;
      const add = splitTags(args.add_tags ?? []);
      const remove = splitTags(args.remove_tags ?? []).map((t) => t.toLowerCase());
      if (status === undefined && priority === undefined && !add.length && !remove.length) {
        throw toolError("BAD_INPUT", "Say what to change: status, priority or tags.");
      }
      const identity = callerIdentity(extra);
      if (remove.length && identity.trust !== "staff") {
        throw toolError("PRECONDITION", STAFF_ONLY_REMOVE_TAGS);
      }
      const ticket = await loadOwnTicket(args.ticket_id, identity);

      const change = {};
      if (status !== undefined) change.status = status;
      if (priority !== undefined) change.priority = priority;
      if (add.length || remove.length) {
        // PUT replaces the whole tag list, so merge with what is on the ticket.
        const current = Array.isArray(ticket.tags) ? ticket.tags : [];
        const kept = current.filter((t) => !remove.includes(String(t).toLowerCase()));
        const lower = kept.map((t) => String(t).toLowerCase());
        change.tags = [...kept, ...add.filter((t) => !lower.includes(t.toLowerCase()))];
      }
      const updated = await fdApi("PUT", `/tickets/${ticket.id}`, { body: change });
      const parts = [
        status !== undefined ? `status ${statusName(updated?.status ?? status)}` : null,
        priority !== undefined ? `priority ${priorityName(updated?.priority ?? priority)}` : null,
        change.tags ? `tags ${change.tags.length ? change.tags.join(", ") : "(none)"}` : null,
      ].filter(Boolean);
      return {
        updated: true,
        ticketId: ticket.id,
        status: statusName(updated?.status ?? status ?? ticket.status),
        priority: priorityName(updated?.priority ?? priority ?? ticket.priority),
        tags: updated?.tags ?? change.tags ?? ticket.tags ?? [],
        summary: `Updated ticket #${ticket.id}: ${parts.join("; ")}.`,
      };
    }),
  );
}

module.exports = { registerTicketTools };
