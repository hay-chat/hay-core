/**
 * Ticket tools — the hand-off and follow-up steps of a support playbook.
 *
 *   movidesk_get_ticket       GET /tickets?id= (clients + actions in one response)
 *   movidesk_create_ticket    GET /persons (or POST /persons) → POST /tickets
 *   movidesk_add_reply        GET /tickets?id= → PATCH /tickets?id= (public action)
 *   movidesk_add_note         GET /tickets?id= → PATCH /tickets?id= (internal action)
 *
 * Every tool that opens or changes an existing ticket checks the caller first,
 * before anything is returned or written: staff, or the verified customer who
 * is a client on the ticket. A typed email/phone is never enough.
 *
 * A ticket opened for a customer nobody verified is tagged UNVERIFIED_TAG and
 * says so in its internal action; its public action is a neutral line, never
 * model-written text posted as the customer's own words. The tool answers the
 * same whether or not Movidesk already knew that email.
 *
 * Movidesk allows 10 requests per minute per account, so each tool spends as
 * few as it can (the ticket and its first two actions are one POST).
 *
 * Docs: https://atendimento.movidesk.com/kb/article/256/movidesk-ticket-api
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const { mdApi } = require("../lib/client");
const { handle, textToHtml, truncate } = require("../lib/format");
const {
  HAY_TICKET_TAG,
  UNVERIFIED_TAG,
  TICKET_PUBLIC,
  ACTION_INTERNAL,
  ACTION_PUBLIC,
  agentId,
  cleanEmail,
  statusName,
  findOrCreateClient,
  idFrom,
  loadOwnTicket,
  latestPublicActions,
  addAction,
} = require("../lib/movidesk");

const ticketId = z.union([z.string(), z.number()]).describe("The ticket number, e.g. 123 or #123.");

/** The customer-visible first action of a ticket Hay.chat opens; the details go in an internal action. */
const NEUTRAL_DESCRIPTION =
  "Hay.chat opened this request from a chat conversation. Our team will reply here.";

/** Tags from a list or a comma/space separated string, de-duplicated. */
function splitTags(value) {
  const raw = Array.isArray(value) ? value : String(value ?? "").split(/[\s,]+/);
  return [...new Set(raw.map((tag) => String(tag).trim()).filter(Boolean))];
}

function registerTicketTools(server) {
  server.tool(
    "movidesk_get_ticket",
    "Open a Movidesk ticket by number: subject, status, category, urgency, whether someone " +
      "is assigned, and the latest public messages (internal notes are left out). Only the " +
      "verified customer's own tickets updated in the last 90 days. Use it when a customer " +
      "asks about the status of a request.",
    { ticket_id: ticketId },
    handle(async (args, extra) => {
      const ticket = await loadOwnTicket(args.ticket_id, callerIdentity(extra));
      const latest = latestPublicActions(ticket).map((a) => ({
        ...a,
        text: truncate(a.text, 1500),
      }));
      const assigned = Boolean(ticket.owner?.id);
      return {
        ticket: {
          id: ticket.id,
          subject: ticket.subject ?? null,
          status: statusName(ticket),
          category: ticket.category ?? null,
          urgency: ticket.urgency ?? null,
          assigned,
          createdAt: ticket.createdDate ?? null,
          updatedAt: ticket.lastUpdate ?? null,
          resolvedAt: ticket.resolvedIn ?? null,
        },
        latestPublicMessages: latest,
        summary:
          `Ticket #${ticket.id} "${ticket.subject ?? ""}" is ${statusName(ticket)}` +
          (assigned ? ", assigned to an agent." : ", not assigned to an agent yet."),
      };
    }),
  );

  server.tool(
    "movidesk_create_ticket",
    "Open a Movidesk ticket so the team can take over: a subject, a summary of what the " +
      "customer needs (written for the team), and how to reach the customer (email, or phone " +
      "with a name). Optionally the transcript and tags. The summary and transcript go in an " +
      "internal action; the customer only sees a neutral line. The ticket is tagged " +
      `"${HAY_TICKET_TAG}", and "${UNVERIFIED_TAG}" when the customer is not verified. ` +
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
      if (email) email = cleanEmail(email);
      const name = args.name?.trim() || undefined;
      if (!email && !name) {
        throw toolError("BAD_INPUT", "Movidesk needs the customer's name with a phone number.");
      }

      const author = { id: agentId() };
      // Nobody verified who typed this email/phone: Movidesk files the ticket
      // under that customer, so the team must see it was not confirmed.
      const unverified = identity.trust === "none";
      // With an email, an unverified caller's typed phone stays out of the client
      // record: a new person is then created from the same fields whether or not the
      // email is known, so a phone Movidesk rejects cannot reveal which emails exist.
      // The team still sees the phone in the internal action.
      const client = await findOrCreateClient({
        email,
        phone: unverified && email ? undefined : phone,
        name,
      });

      const reachBy = [email ? `Email: ${email}` : null, phone ? `Phone: ${phone}` : null]
        .filter(Boolean)
        .join(" · ");
      const note = [
        unverified
          ? "Identity not verified: Hay.chat could not confirm that the person in the chat owns " +
            "this email/phone. Check before sharing account details."
          : null,
        summary,
        `Customer: ${[name, reachBy].filter(Boolean).join(" · ")}`,
        args.transcript?.trim() ? `--- Conversation ---\n${args.transcript.trim()}` : null,
      ]
        .filter(Boolean)
        .join("\n\n");

      const created = await mdApi("POST", "/tickets", {
        query: { returnAllProperties: "false" },
        body: {
          type: TICKET_PUBLIC,
          subject,
          createdBy: author,
          clients: [client],
          actions: [
            {
              type: ACTION_PUBLIC,
              description: textToHtml(NEUTRAL_DESCRIPTION),
              createdBy: author,
            },
            { type: ACTION_INTERNAL, description: textToHtml(note), createdBy: author },
          ],
          tags: splitTags([
            HAY_TICKET_TAG,
            ...(unverified ? [UNVERIFIED_TAG] : []),
            ...splitTags(args.tags ?? []),
          ]),
        },
      });
      const id = idFrom(created);
      if (!id) {
        throw toolError(
          "OUTCOME_UNKNOWN",
          "Movidesk did not return a ticket number. Do not open another ticket; tell the " +
            "customer the team has their request and hand off.",
        );
      }
      return {
        created: true,
        ticketId: id,
        identityVerified: !unverified,
        summary:
          `Opened ticket #${id}. The team will follow up` +
          (email ? ` by email at ${email}.` : ` by phone at ${phone}.`),
      };
    }),
  );

  server.tool(
    "movidesk_add_reply",
    "Add a public reply to a Movidesk ticket. It shows in the ticket history the customer " +
      "sees, and Movidesk may email it to them, depending on the account's settings. Write it " +
      "as the message the customer will read. Only on the verified customer's own tickets.",
    {
      ticket_id: ticketId,
      message: z.string().describe("The reply the customer will read."),
    },
    handle(async (args, extra) => {
      const message = args.message.trim();
      if (!message) throw toolError("BAD_INPUT", "The reply is empty.");
      const ticket = await loadOwnTicket(args.ticket_id, callerIdentity(extra));
      await addAction(ticket.id, ACTION_PUBLIC, textToHtml(message));
      return {
        added: true,
        ticketId: ticket.id,
        summary: `Added a public reply to ticket #${ticket.id}.`,
      };
    }),
  );

  server.tool(
    "movidesk_add_note",
    "Add an internal note to a Movidesk ticket. Only the team sees it; the customer is not " +
      "notified. Use it to hand context to the agent who picks the ticket up. Only on the " +
      "verified customer's own tickets.",
    {
      ticket_id: ticketId,
      note: z.string().describe("The note for the team, e.g. 'Customer confirmed the address'."),
    },
    handle(async (args, extra) => {
      const note = args.note.trim();
      if (!note) throw toolError("BAD_INPUT", "The note is empty.");
      const ticket = await loadOwnTicket(args.ticket_id, callerIdentity(extra));
      await addAction(ticket.id, ACTION_INTERNAL, textToHtml(note));
      return {
        added: true,
        ticketId: ticket.id,
        summary: `Added an internal note to ticket #${ticket.id}.`,
      };
    }),
  );
}

module.exports = { registerTicketTools };
