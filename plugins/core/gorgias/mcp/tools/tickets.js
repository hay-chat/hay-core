/**
 * Ticket tools: read a ticket, hand a conversation to the team as a new ticket,
 * and work an existing one (reply, internal note, assign, tag, status).
 *
 * Every tool takes the ticket number customers see ("#1234") and resolves team
 * and agent names itself. Writes check who is asking first (assertTicketAccess):
 * replies, assignments, tags and status need staff or the ticket's verified
 * customer; an internal note also accepts the ticket's email typed by an
 * unverified customer. A ticket opened for an unverified caller is tagged
 * UNVERIFIED_TAG and its internal note says so.
 *
 * @see https://developers.gorgias.com/reference/get-ticket
 * @see https://developers.gorgias.com/reference/create-ticket
 * @see https://developers.gorgias.com/reference/update-ticket
 * @see https://developers.gorgias.com/reference/create-ticket-message
 * @see https://developers.gorgias.com/reference/create-ticket-tags
 * @see https://developers.gorgias.com/docs/create-a-new-message-in-ticket-via-api
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, ownsRecord, sameEmail, NOT_VERIFIED } = require("@hay/plugin-sdk/identity");
const { gorgias } = require("../lib/client");
const { handle, compact, toHtml } = require("../lib/format");
const {
  normalizeEmail,
  fold,
  parseTicketId,
  ticketUrl,
  summarizeTicket,
  summarizeMessage,
  isInternalNote,
  loadTicket,
  ticketCustomerMatches,
  assertTicketAccess,
  currentUser,
  resolveTeam,
  resolveAgent,
  personName,
} = require("../lib/gorgias");

/** Every ticket Hay.chat creates carries this tag (same as the hand-off route in src/tickets.ts). */
const HAY_TICKET_TAG = "hay-handoff";
/** Added when nobody verified that the caller owns the email the ticket is opened for. */
const UNVERIFIED_TAG = "hay-identity-unverified";
const MAX_SUBJECT = 998;
const MAX_MESSAGES = 10;
const MAX_TAGS = 10;
const MAX_SNOOZE_DAYS = 365;

const PRIORITIES = {
  low: "low",
  normal: "normal",
  medium: "normal",
  high: "high",
  urgent: "critical",
  critical: "critical",
};

const ticketIdArg = z
  .union([z.number(), z.string()])
  .describe('The Gorgias ticket number, e.g. 1234 or "#1234".');
const customerEmailArg = z
  .string()
  .optional()
  .describe(
    "Email the customer gave you. Needed when the conversation's customer is not verified: " +
      "it must be the email on the ticket.",
  );

/** Replies, assignments, tags and status: the ticket's verified customer or staff only. */
const ONLY_VERIFIED = " Only on the verified customer's own tickets (anyone's from the dashboard).";

const textArg = (what) => z.string().describe(what);

function requireText(value, what) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw toolError("BAD_INPUT", `${what} is empty.`);
  return text;
}

/**
 * Read the ticket and check the caller may act on it. A `customerEmail` typed
 * by an unverified customer counts only with `allowTypedEmail` (internal notes).
 */
async function ticketFor(ticketIdValue, extra, { customerEmail, allowTypedEmail = false } = {}) {
  const ticketId = parseTicketId(ticketIdValue);
  const ticket = await loadTicket(ticketId);
  await assertTicketAccess(callerIdentity(extra), ticket, customerEmail, { allowTypedEmail });
  return ticket;
}

function writeFailed(err, ticketId, what) {
  if (err && err.code === "OUTCOME_UNKNOWN") {
    err.message += ` Read ticket #${ticketId} with gorgias_get_ticket to see whether ${what} went through.`;
  }
  return err;
}

/** "a, b" or ["a", "b"] → unique trimmed tag names. */
function tagList(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(",");
  const seen = new Map();
  for (const tag of raw.map((t) => String(t).trim()).filter(Boolean)) {
    if (!seen.has(fold(tag))) seen.set(fold(tag), tag.slice(0, 100));
  }
  return [...seen.values()];
}

/** The snooze end: an ISO date/time (no offset = UTC) or a number of days from now. */
function snoozeUntil({ snooze_until: until, snooze_days: days }, now = Date.now()) {
  let at;
  let assumedUtc = false;
  if (until) {
    const raw = String(until).trim();
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(raw);
    assumedUtc = !hasZone;
    at = Date.parse(dateOnly ? `${raw}T09:00:00Z` : hasZone ? raw : `${raw}Z`);
    if (Number.isNaN(at)) {
      throw toolError(
        "BAD_INPUT",
        `"${raw}" is not a date. Use 2026-12-24 or 2026-12-24T15:00:00+01:00.`,
      );
    }
  } else if (days !== undefined) {
    if (!(days > 0)) throw toolError("BAD_INPUT", "snooze_days must be more than 0.");
    at = now + days * 86400000;
  } else {
    throw toolError("BAD_INPUT", "Say until when to snooze: snooze_until (a date) or snooze_days.");
  }
  if (at <= now) throw toolError("BAD_INPUT", "The snooze end is in the past. Pick a later date.");
  if (at > now + MAX_SNOOZE_DAYS * 86400000) {
    throw toolError("BAD_INPUT", `Snooze for at most ${MAX_SNOOZE_DAYS} days.`);
  }
  return { iso: new Date(at).toISOString(), assumedUtc };
}

/** "resolved", "done", "reopen", "pending"… → open | closed | snoozed. */
function normalizeStatus(value) {
  const s = fold(value);
  if (["open", "opened", "reopen", "re-open", "reopened", "active", "unresolved"].includes(s))
    return "open";
  if (
    [
      "closed",
      "close",
      "resolved",
      "resolve",
      "solved",
      "done",
      "finished",
      "complete",
      "completed",
    ].includes(s)
  ) {
    return "closed";
  }
  if (["snoozed", "snooze", "pending", "on hold", "hold", "waiting", "later"].includes(s))
    return "snoozed";
  throw toolError("BAD_INPUT", `Unknown status "${value}". Use open, closed or snoozed.`);
}

/**
 * The reply for a public message, built from the customer's last message on
 * the ticket: same channel and integration, addresses swapped.
 * TODO(verify): non-email channels (chat, SMS, social) against a live account;
 * the API docs only show the email case.
 */
function replyFromLastCustomerMessage(ticket, text, senderId) {
  const messages = Array.isArray(ticket.messages) ? ticket.messages : [];
  const inbound = messages
    .filter((m) => !m.from_agent && !isInternalNote(m) && m.source && m.source.from)
    .sort((a, b) => Date.parse(a.created_datetime) - Date.parse(b.created_datetime))
    .pop();
  if (!inbound || ["api", "internal-note"].includes(inbound.channel)) {
    throw toolError(
      "PRECONDITION",
      `Ticket #${ticket.id} has no message from the customer on a channel Hay.chat can answer ` +
        "(it was opened by the team or through the API). Add an internal note with " +
        "gorgias_add_note so the team replies from Gorgias.",
    );
  }
  const person = (p) => compact({ name: p && p.name, address: p && p.address });
  const ourAddress = Array.isArray(inbound.source.to) ? inbound.source.to[0] : null;
  // Gorgias' docs only show replies that name the receiving address. A channel
  // without one is not guessed at: the team answers it from Gorgias.
  if (!ourAddress || !ourAddress.address) {
    throw toolError(
      "PRECONDITION",
      `Ticket #${ticket.id} came in on ${inbound.channel}, which Hay.chat cannot reply on (Gorgias gives no address to answer from). Do not retry: hand the conversation off to the team, and add an internal note with gorgias_add_note so they reply from Gorgias.`,
      { details: { reason: "CHANNEL_NOT_REPLYABLE", channel: inbound.channel } },
    );
  }
  return compact({
    channel: inbound.channel,
    via: "api",
    from_agent: true,
    sender: { id: senderId },
    receiver: ticket.customer && ticket.customer.id ? { id: ticket.customer.id } : null,
    integration_id: inbound.integration_id,
    source: {
      type: inbound.source.type || inbound.channel,
      from: person(ourAddress),
      to: [person(inbound.source.from)],
    },
    subject: inbound.channel === "email" && ticket.subject ? `Re: ${ticket.subject}` : null,
    body_text: text,
    body_html: toHtml(text),
  });
}

function registerTicketTools(server) {
  server.tool(
    "gorgias_get_ticket",
    "Read one Gorgias ticket: status, subject, assigned agent and team, tags, and its last 10 " +
      "messages (customer messages, agent replies and, for staff only, internal notes). Use it to " +
      "tell the customer where their request stands.",
    { ticket_id: ticketIdArg },
    handle(async ({ ticket_id }, extra) => {
      const ticketId = parseTicketId(ticket_id);
      const ticket = await loadTicket(ticketId);
      const identity = callerIdentity(extra);
      // Customer data: only the verified customer's own tickets (staff see any).
      if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
      if (
        identity.trust === "verified" &&
        !(await ticketCustomerMatches(ticket, (c) => ownsRecord(identity, c)))
      ) {
        throw toolError(
          "PRECONDITION",
          "That ticket belongs to a different customer. Only the customer's own tickets can be read.",
        );
      }

      const all = Array.isArray(ticket.messages) ? ticket.messages : [];
      // Internal notes are the team's; a customer never sees them.
      const visible = identity.trust === "staff" ? all : all.filter((m) => !isInternalNote(m));
      const messages = visible
        .slice()
        .sort((a, b) => Date.parse(a.created_datetime) - Date.parse(b.created_datetime))
        .slice(-MAX_MESSAGES)
        .map(summarizeMessage);
      const summary = summarizeTicket(ticket);
      const who = summary.assignedAgent || summary.assignedTeam;
      return {
        ticket: { ...summary, customer: personName(ticket.customer) },
        messages,
        olderMessages: Math.max(0, visible.length - messages.length),
        summary:
          `Ticket #${ticket.id}${ticket.subject ? ` "${ticket.subject}"` : ""} is ${summary.status}` +
          (summary.snoozedUntil ? ` until ${summary.snoozedUntil}` : "") +
          (who ? `, handled by ${who}` : ", not assigned yet") +
          ".",
      };
    }),
  );

  server.tool(
    "gorgias_create_ticket",
    "Hand the conversation to the team: create a Gorgias ticket for the customer with your summary " +
      "(and optionally the transcript) as an internal note, tagged hay-handoff (and " +
      `${UNVERIFIED_TAG} when the customer's email is not verified). Optionally set the ` +
      "priority and assign a team or agent by name. Check gorgias_find_customer first so you do " +
      "not open a second ticket for the same request.",
    {
      customer_email: textArg(
        'The customer\'s email address; the team replies there, e.g. "ana@example.com".',
      ),
      customer_name: z.string().optional().describe("The customer's name, if known."),
      subject: textArg('One line for the team, e.g. "Refund for damaged mug, order #1001".'),
      summary: textArg(
        "What the customer needs and what was already tried, written for the team. Include order " +
          "numbers and anything they promised.",
      ),
      transcript: z
        .string()
        .optional()
        .describe("The conversation so far, one line per message, if the team needs it."),
      priority: z
        .string()
        .optional()
        .describe("low, normal, high or urgent. Defaults to the account's default."),
      team: z.string().optional().describe('Team to assign, by name, e.g. "Billing".'),
      agent: z.string().optional().describe("Agent to assign, by name or email."),
      tags: z
        .union([z.array(z.string()), z.string()])
        .optional()
        .describe('Extra tags, e.g. ["refund", "vip"]. hay-handoff is always added.'),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const subject = requireText(args.subject, "The subject").slice(0, MAX_SUBJECT);
      const summary = requireText(args.summary, "The summary");
      const asked = normalizeEmail(args.customer_email);
      if (!asked) {
        throw toolError(
          "BAD_INPUT",
          "A valid customer email is needed so the team can reply. Ask the customer for it.",
        );
      }
      // A verified customer opens tickets for themselves only.
      if (identity.trust === "verified" && identity.email && !sameEmail(identity.email, asked)) {
        throw toolError(
          "PRECONDITION",
          "That is not the verified customer's email. Create the ticket with their own email address.",
        );
      }
      const emailVerified =
        identity.trust === "verified" &&
        Boolean(identity.email) &&
        sameEmail(identity.email, asked);
      // Gorgias files the ticket under the existing customer with this email,
      // so the team must see when nobody confirmed the caller owns it.
      const unverified = identity.trust !== "staff" && !emailVerified;

      let priority;
      if (args.priority) {
        priority = PRIORITIES[fold(args.priority)];
        if (!priority)
          throw toolError(
            "BAD_INPUT",
            `Unknown priority "${args.priority}". Use low, normal, high or urgent.`,
          );
      }
      // Resolve every name before writing, so a typo never leaves a half-made ticket.
      const [team, agent, me] = await Promise.all([
        args.team ? resolveTeam(args.team) : null,
        args.agent ? resolveAgent(args.agent) : null,
        currentUser(),
      ]);
      const tags = tagList([
        HAY_TICKET_TAG,
        ...(unverified ? [UNVERIFIED_TAG] : []),
        ...tagList(args.tags || []),
      ]).slice(0, MAX_TAGS);
      const name = typeof args.customer_name === "string" ? args.customer_name.trim() : "";

      const note = [
        unverified
          ? "Identity not verified: Hay.chat could not confirm that the person in the chat owns " +
            "this email. Check before sharing account details."
          : null,
        summary,
        `Customer: ${[name, asked].filter(Boolean).join(" · ")}`,
        args.transcript && args.transcript.trim()
          ? `--- Conversation ---\n${args.transcript.trim()}`
          : null,
        "Created by Hay.chat.",
      ]
        .filter(Boolean)
        .join("\n\n");

      const body = compact({
        subject,
        channel: "api",
        via: "api",
        from_agent: true,
        status: "open",
        priority,
        customer: compact({ email: asked, name }),
        assignee_team: team ? { id: team.id } : null,
        assignee_user: agent ? { id: agent.id } : null,
        tags: tags.map((tag) => ({ name: tag })),
        messages: [
          {
            channel: "internal-note",
            via: "internal-note",
            from_agent: true,
            public: false,
            sender: { id: me.id },
            body_text: note,
            body_html: toHtml(note),
          },
        ],
      });

      let created;
      try {
        created = await gorgias("POST", "/api/tickets", { body });
      } catch (err) {
        if (err && err.code === "OUTCOME_UNKNOWN") {
          err.message += ` Check gorgias_find_customer for ${asked} before creating it again.`;
        }
        throw err;
      }
      const assigned = [team && `team ${team.name}`, agent && personName(agent, "an agent")]
        .filter(Boolean)
        .join(" and ");
      return {
        ticketId: created.id,
        identityVerified: !unverified,
        url: ticketUrl(created.id),
        summary:
          `Created Gorgias ticket #${created.id} for ${asked}` +
          (assigned ? `, assigned to ${assigned}` : "") +
          ". The team will reply by email.",
      };
    }),
  );

  server.tool(
    "gorgias_add_note",
    "Add an internal note to a Gorgias ticket for the team. The customer never sees it. Use it to " +
      "pass on what you learned in this conversation. An unverified customer must give the " +
      "ticket's email as customer_email.",
    {
      ticket_id: ticketIdArg,
      note: textArg("The note, written for the team."),
      customer_email: customerEmailArg,
    },
    handle(async ({ ticket_id, note, customer_email }, extra) => {
      const text = requireText(note, "The note");
      const ticket = await ticketFor(ticket_id, extra, {
        customerEmail: customer_email,
        allowTypedEmail: true,
      });
      const me = await currentUser();
      try {
        await gorgias("POST", `/api/tickets/${ticket.id}/messages`, {
          body: {
            channel: "internal-note",
            via: "api",
            from_agent: true,
            public: false,
            sender: { id: me.id },
            body_text: text,
            body_html: toHtml(text),
          },
        });
      } catch (err) {
        throw writeFailed(err, ticket.id, "the note");
      }
      return { ticketId: ticket.id, summary: `Added an internal note to ticket #${ticket.id}.` };
    }),
  );

  server.tool(
    "gorgias_reply_to_ticket",
    "Send a public reply on a Gorgias ticket. It goes to the customer on the channel they last " +
      "wrote from (email, chat, SMS…), as the connected Gorgias user. Only for a ticket the customer " +
      "started; for a ticket Hay.chat created, add a note instead." +
      ONLY_VERIFIED,
    {
      ticket_id: ticketIdArg,
      message: textArg("The reply, exactly as the customer should read it."),
    },
    handle(async ({ ticket_id, message }, extra) => {
      const text = requireText(message, "The reply");
      const ticket = await ticketFor(ticket_id, extra);
      const me = await currentUser();
      const body = replyFromLastCustomerMessage(ticket, text, me.id);
      try {
        await gorgias("POST", `/api/tickets/${ticket.id}/messages`, { body });
      } catch (err) {
        throw writeFailed(err, ticket.id, "the reply");
      }
      return {
        ticketId: ticket.id,
        channel: body.channel,
        summary: `Replied on ticket #${ticket.id} by ${body.channel}.`,
      };
    }),
  );

  server.tool(
    "gorgias_assign_ticket",
    "Assign a Gorgias ticket to a team and/or an agent, by name (agents also by email), or " +
      "unassign it. gorgias_list_teams_and_agents lists the names." +
      ONLY_VERIFIED,
    {
      ticket_id: ticketIdArg,
      team: z.string().optional().describe('Team name, e.g. "Billing".'),
      agent: z.string().optional().describe('Agent name or email, e.g. "Maria".'),
      unassign: z.boolean().optional().describe("true to remove the agent and team instead."),
    },
    handle(async ({ ticket_id, team: teamName, agent: agentName, unassign }, extra) => {
      if (!unassign && !teamName && !agentName) {
        throw toolError("BAD_INPUT", "Say which team or agent to assign, or set unassign.");
      }
      const ticket = await ticketFor(ticket_id, extra);
      const [team, agent] = unassign
        ? [null, null]
        : await Promise.all([
            teamName ? resolveTeam(teamName) : null,
            agentName ? resolveAgent(agentName) : null,
          ]);
      const update = unassign
        ? { assignee_user: null, assignee_team: null }
        : compact({
            assignee_team: team ? { id: team.id } : null,
            assignee_user: agent ? { id: agent.id } : null,
          });
      try {
        await gorgias("PUT", `/api/tickets/${ticket.id}`, { body: update });
      } catch (err) {
        throw writeFailed(err, ticket.id, "the assignment");
      }
      const to = [team && `team ${team.name}`, agent && personName(agent, "an agent")]
        .filter(Boolean)
        .join(" and ");
      return {
        ticketId: ticket.id,
        summary: unassign
          ? `Ticket #${ticket.id} is no longer assigned.`
          : `Assigned ticket #${ticket.id} to ${to}.`,
      };
    }),
  );

  server.tool(
    "gorgias_tag_ticket",
    "Add tags to a Gorgias ticket (existing tags stay). A tag that does not exist yet is created." +
      ONLY_VERIFIED,
    {
      ticket_id: ticketIdArg,
      tags: z
        .union([z.array(z.string()), z.string()])
        .describe('Tags to add, e.g. ["refund", "damaged"] or "refund, damaged".'),
    },
    handle(async ({ ticket_id, tags }, extra) => {
      const names = tagList(tags);
      if (!names.length) throw toolError("BAD_INPUT", "Give at least one tag.");
      if (names.length > MAX_TAGS)
        throw toolError("BAD_INPUT", `Add at most ${MAX_TAGS} tags at a time.`);
      const ticket = await ticketFor(ticket_id, extra);
      try {
        await gorgias("POST", `/api/tickets/${ticket.id}/tags`, { body: { names } });
      } catch (err) {
        throw writeFailed(err, ticket.id, "the tags");
      }
      return { ticketId: ticket.id, summary: `Tagged ticket #${ticket.id}: ${names.join(", ")}.` };
    }),
  );

  server.tool(
    "gorgias_set_ticket_status",
    "Open, close or snooze a Gorgias ticket. Close it when the customer's request is fully " +
      "resolved; snooze it until a date when you are waiting on something (it reopens by itself)." +
      ONLY_VERIFIED,
    {
      ticket_id: ticketIdArg,
      status: z
        .string()
        .describe("open, closed or snoozed (resolved, reopen and pending are understood too)."),
      snooze_until: z
        .string()
        .optional()
        .describe(
          'For snoozed: when it reopens, e.g. "2026-12-24" or "2026-12-24T15:00:00+01:00" (no offset = UTC).',
        ),
      snooze_days: z
        .number()
        .optional()
        .describe("For snoozed: reopen after this many days, e.g. 3."),
    },
    handle(async (args, extra) => {
      const status = normalizeStatus(args.status);
      // Validate the snooze before reading or writing anything.
      const snooze = status === "snoozed" ? snoozeUntil(args) : null;
      const ticket = await ticketFor(args.ticket_id, extra);
      // Gorgias keeps a snoozed ticket closed until snooze_datetime, then reopens it.
      // TODO(verify): that a closed status plus snooze_datetime is how the API snoozes.
      const update =
        status === "snoozed"
          ? { status: "closed", snooze_datetime: snooze.iso }
          : { status, snooze_datetime: null };
      try {
        await gorgias("PUT", `/api/tickets/${ticket.id}`, { body: update });
      } catch (err) {
        throw writeFailed(err, ticket.id, "the status change");
      }
      return {
        ticketId: ticket.id,
        status,
        snoozedUntil: snooze ? snooze.iso : undefined,
        summary:
          status === "snoozed"
            ? `Snoozed ticket #${ticket.id} until ${snooze.iso}${snooze.assumedUtc ? " (UTC)" : ""}; it reopens then.`
            : `Ticket #${ticket.id} is now ${status}.`,
      };
    }),
  );
}

module.exports = {
  registerTicketTools,
  snoozeUntil,
  normalizeStatus,
  tagList,
  HAY_TICKET_TAG,
  UNVERIFIED_TAG,
};
