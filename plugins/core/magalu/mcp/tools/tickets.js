/**
 * SAC tickets (protocolos).
 *
 *   magalu_list_tickets    GET /seller/v0/tickets                         seller's team only
 *   magalu_get_ticket      GET /seller/v0/tickets[/{id}] + /messages
 *   magalu_answer_ticket   POST /seller/v0/tickets/{id}/messages          seller's team only
 *
 * Answering is for the seller's own team (staff) only. Magalu gives the
 * seller the buyer's email/phone on the order, so a customer can READ their
 * own ticket after the identity check, but a reply in a ticket is posted in
 * the store's name to the buyer and to Magalu's SAC, and stays on the
 * store's record with Magalu: a chat visitor can never trigger it.
 *
 * @see https://developers.magalu.com/docs/apis/sac/overview
 * @see https://developers.magalu.com/docs/apis/sac/ref/sac-v-0-seller-create-ticket-message
 * @see https://developers.magalu.com/docs/apis/sandbox/sac/message
 */

const { z } = require("zod");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { magaluApi, MagaluApiError } = require("../lib/client");
const { resolveOrder, assertOrderAccess, EMAIL_HINT, PHONE_HINT } = require("../lib/orders");
const {
  TICKET_REF_HINT,
  statusFilter,
  typeFilter,
  ticketBrief,
  listTickets,
  resolveTickets,
  singleTicket,
  ticketMessages,
  customerVisible,
  messageView,
} = require("../lib/tickets");
const { checkReplyText, MESSAGE_MAX } = require("../lib/text-policy");
const { ok, fail, toolError, compact, dateFilter, READ, WRITE } = require("../lib/format");

const MAX_SHOWN = 20;
// Identifies the author in the seller's own system (Magalu's `owner.code`).
const AUTHOR_CODE = "ai-assistant";

const STAFF_ONLY_ANSWER =
  "Only the seller's team can post a reply in a Magalu ticket. Nothing was sent. Answer the " +
  "customer here in the chat, or hand off to the team.";

const isStaff = (extra) => callerIdentity(extra).trust === "staff";

/**
 * For anyone but the seller's team, every order the matched tickets belong
 * to must pass the order identity check before anything about them is shown.
 */
async function assertTicketsAccess(extra, tickets, given) {
  if (isStaff(extra)) return;
  if (tickets.some((t) => !t.order?.code)) {
    throw toolError(
      "PRECONDITION",
      "This ticket can only be opened by the seller's team. Hand off to the team.",
    );
  }
  const codes = [...new Set(tickets.map((t) => t.order.code))];
  if (codes.length > 3) {
    throw toolError("PRECONDITION", "Ask the customer for the ticket's protocol number instead.");
  }
  for (const code of codes) {
    const order = await resolveOrder(code);
    assertOrderAccess(extra, order, given);
  }
}

const authorName = () => (process.env.MAGALU_TICKET_AUTHOR || "").trim() || "Atendimento";

function registerTicketTools(server) {
  server.registerTool(
    "magalu_list_tickets",
    {
      description:
        "List the store's Magalu SAC tickets (for the seller's own team), by default the ones " +
        "waiting for the seller's answer, soonest deadline first. Filter by status (waiting, " +
        "closed, all, or a Magalu status), type (shipping, cancellation), order number or " +
        "answer-by date. Up to 20.",
      inputSchema: {
        status: z
          .string()
          .optional()
          .describe('waiting (default: waiting for the seller), closed, all, or a Magalu status like "waiting_customer".'),
        type: z.string().optional().describe("shipping or cancellation."),
        order_code: z.string().optional().describe("Only the tickets of this order."),
        due_before: z.string().optional().describe("Answer due on or before this date (YYYY-MM-DD)."),
        limit: z.number().int().min(1).max(20).optional().describe("How many (default 10)."),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        if (!isStaff(extra)) {
          throw toolError(
            "PRECONDITION",
            "Listing the store's tickets is only for the seller's own team. Ask the customer for " +
              "the ticket's protocol number or the order number and use magalu_get_ticket.",
          );
        }
        const { results, meta } = await listTickets({
          status: statusFilter(args.status),
          type: typeFilter(args.type),
          order__code: args.order_code?.trim() || undefined,
          due_date_lte: dateFilter(args.due_before, true),
          _sort: "due_date:asc",
          _limit: args.limit || 10,
        });
        const tickets = results.map(ticketBrief);
        return ok({
          tickets,
          summary: tickets.length
            ? `${tickets.length} ticket(s)${meta?.links?.next ? "; more exist, narrow the filters" : ""}. Open one with magalu_get_ticket.`
            : "No tickets match.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "magalu_get_ticket",
    {
      description:
        "Open a Magalu SAC ticket (protocolo) by its protocol number, its id, or the order " +
        "number: type, reason, status, who has to act next, the answer deadline, the items and " +
        "the latest messages. For a customer, pass the email or phone they used on the order; " +
        "they see only the messages exchanged with them.",
      inputSchema: {
        ticket: z.string().describe(TICKET_REF_HINT),
        email: z.string().optional().describe(EMAIL_HINT),
        phone: z.string().optional().describe(PHONE_HINT),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const staff = isStaff(extra);
        const tickets = await resolveTickets(args.ticket);
        await assertTicketsAccess(extra, tickets, { email: args.email, phone: args.phone });
        const ticket = singleTicket(tickets);
        const { messages, more } = await ticketMessages(ticket.id);
        const visible = staff ? messages : messages.filter(customerVisible);
        const shown = visible.slice(-MAX_SHOWN);
        const brief = ticketBrief(ticket);
        return ok(
          compact({
            ticket: brief,
            messages: shown.map((m) => messageView(m, staff)),
            olderMessagesNotShown: visible.length > shown.length || more ? true : null,
            summary:
              `Ticket ${brief.protocol || brief.id} (${brief.type || "request"}` +
              `${brief.reason ? `, ${brief.reason}` : ""}): ${brief.statusText}` +
              (brief.answerBy ? `, answer by ${brief.answerBy}` : "") +
              ".",
            next: brief.closed
              ? "The ticket is closed; nothing more can be added to it."
              : staff && brief.waitingFor === "seller"
                ? "Magalu is waiting for the store's answer. Reply with magalu_answer_ticket."
                : null,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "magalu_answer_ticket",
    {
      description:
        "Post the store's reply in a Magalu SAC ticket (WRITE), to the customer (default) or to " +
        "Magalu's SAC team. Only for an open ticket; at most 3,000 characters, no emails or " +
        "phone/WhatsApp numbers. Magalu moderates the reply before it is shown. Read the " +
        "ticket with magalu_get_ticket first. For the seller's own team only; a customer in " +
        "the chat cannot have a reply posted.",
      inputSchema: {
        ticket: z.string().describe(TICKET_REF_HINT),
        text: z.string().describe(`The reply, at most ${MESSAGE_MAX} characters.`),
        to: z
          .enum(["customer", "magalu"])
          .optional()
          .describe("customer (default) or magalu, for Magalu's SAC team."),
      },
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        // Checked before Magalu is asked, so nothing depends on whether the ticket exists.
        if (!isStaff(extra)) throw toolError("PRECONDITION", STAFF_ONLY_ANSWER);
        const text = checkReplyText(args.text);
        const ticket = singleTicket(await resolveTickets(args.ticket));
        const brief = ticketBrief(ticket);
        if (brief.closed) {
          throw toolError(
            "PRECONDITION",
            `Ticket ${brief.protocol || brief.id} is closed; Magalu does not accept new messages on it. Nothing was sent.`,
          );
        }
        const destination = args.to === "magalu" ? "channel" : "customer";

        let res;
        try {
          res = await magaluApi("POST", `/seller/v0/tickets/${encodeURIComponent(ticket.id)}/messages`, {
            body: { message: text, destination, owner: { name: authorName(), code: AUTHOR_CODE } },
          });
        } catch (err) {
          if (err instanceof MagaluApiError && err.status === 400) {
            throw toolError(
              "PRECONDITION",
              `Magalu did not accept the reply: ${err.providerText || "HTTP 400"}. Nothing was sent. ` +
                "Check the ticket with magalu_get_ticket.",
              { details: { status: err.status } },
            );
          }
          throw err;
        }

        return ok(
          compact({
            ticket: brief.protocol || brief.id,
            to: args.to === "magalu" ? "magalu" : "customer",
            transactionId: res?.transaction_id || null,
            text,
            summary:
              `Reply queued on ticket ${brief.protocol || brief.id}. Magalu processes and moderates ` +
              "it before it is shown; check it with magalu_get_ticket in a minute. Do not send it again.",
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerTicketTools };
