/**
 * SAC tickets (protocolos de atendimento) and their messages.
 *
 * Magalu opens a ticket when a buyer (or Magalu itself) raises a problem with
 * an order: delivery, cancellation, exchange, a product question... The
 * seller answers inside the ticket; messages go to the customer or to
 * Magalu's SAC ("channel"), and Magalu moderates them (sensitive data,
 * forbidden terms) before the other side sees them.
 *
 *   GET  /seller/v0/tickets                    filters: protocol, ticket_id, order__code, status, type…
 *   GET  /seller/v0/tickets/{ticket_id}
 *   GET  /seller/v0/tickets/{ticket_id}/messages
 *   POST /seller/v0/tickets/{ticket_id}/messages   → 202 { transaction_id } (asynchronous)
 *
 * @see https://developers.magalu.com/docs/apis/sac/overview
 * @see https://developers.magalu.com/docs/apis/sac/ref/sac-v-0-seller-get-tickets
 * @see https://developers.magalu.com/docs/apis/sac/ref/sac-v-0-seller-get-ticket-messages
 * @see https://developers.magalu.com/docs/apis/sac/ref/sac-v-0-seller-create-ticket-message
 * @see https://developers.magalu.com/docs/apis/sac/async
 * @see https://developers.magalu.com/docs/apis/faq/sac
 */

const { magaluApi, isMissing } = require("./client");
const { orderCode } = require("./orders");
const { toolError, compact, fold } = require("./format");

const TICKET_REF_HINT =
  "The ticket's protocol number (protocolo), its id, or the order number to find the order's " +
  "tickets, e.g. 202301000001123.";

const TICKET_STATUS = {
  waiting_seller: "waiting for the seller's answer",
  waiting_customer: "waiting for the customer",
  waiting_marketplace: "waiting for Magalu",
  waiting_return_info: "waiting for return details",
  waiting_item_return: "waiting for the item to be returned",
  waiting_rating: "waiting for the customer's rating",
  waiting_banking_account: "waiting for the customer's bank account",
  waiting_customer_complement: "waiting for more details from the customer",
  waiting_customer_close_ticket: "waiting for the customer to close it",
  refund_authorized: "refund authorized",
  validating_bank_account: "validating the customer's bank account",
  refund_denied: "refund denied",
  waiting_seller_pickup: "waiting for the seller to collect the item",
  seller_already_pickedup: "item collected by the seller",
  waiting_picked_up: "waiting for the item to be collected",
  waiting_pickup: "waiting for the item to be collected",
  waiting_pickup_schedule: "waiting for a pickup to be scheduled",
  reversal_made: "return completed",
  waiting_refund_release: "waiting for the refund to be released",
  closed: "closed",
};

/** Who has to act next, from the ticket status. */
function nextActor(status) {
  if (status === "waiting_seller" || status === "waiting_seller_pickup") return "seller";
  if (String(status).startsWith("waiting_customer") || status === "waiting_rating") return "customer";
  if (status === "waiting_marketplace" || status === "validating_bank_account") return "magalu";
  return null;
}

const TYPE_WORDS = {
  shipping: "shipping",
  delivery: "shipping",
  entrega: "shipping",
  envio: "shipping",
  cancellation: "cancellation",
  cancel: "cancellation",
  cancelamento: "cancellation",
};

const STATUS_WORDS = {
  waiting: "waiting_seller",
  pending: "waiting_seller",
  open: "waiting_seller",
  aguardando: "waiting_seller",
  pendente: "waiting_seller",
  closed: "closed",
  fechado: "closed",
  encerrado: "closed",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `status` filter for a word like "waiting" or "all" (undefined = no filter). */
function statusFilter(status) {
  const key = fold(status || "waiting").replace(/\s+/g, "_");
  if (["all", "any", "todos", "todas"].includes(key)) return undefined;
  return STATUS_WORDS[key] || key;
}

/** The `type` filter (Magalu filters only shipping and cancellation tickets). */
function typeFilter(type) {
  if (!type) return undefined;
  const mapped = TYPE_WORDS[fold(type)];
  if (!mapped) {
    throw toolError(
      "BAD_INPUT",
      `Magalu can filter tickets by type "shipping" or "cancellation" only, not "${type}". ` +
        "Leave type empty to see every type.",
    );
  }
  return mapped;
}

function ticketBrief(ticket) {
  return compact({
    id: ticket.id,
    protocol: ticket.protocol,
    type: ticket.type,
    reason: ticket.reason,
    status: ticket.status,
    statusText: TICKET_STATUS[ticket.status] || ticket.status,
    closed: Boolean(ticket.closed) || ticket.status === "closed",
    waitingFor: ticket.closed ? null : nextActor(ticket.status),
    answerBy: ticket.closed ? null : ticket.due_date || null,
    openedBy: ticket.origin === "channel" ? "magalu" : ticket.origin,
    openedAt: ticket.created_at,
    updatedAt: ticket.updated_at,
    orderCode: ticket.order?.code,
    items: (ticket.order?.delivery?.items || []).map((i) =>
      compact({ name: i.name, sku: i.external_sku || i.sku, quantity: i.quantity }),
    ),
  });
}

async function listTickets(query) {
  const res = await magaluApi("GET", "/seller/v0/tickets", { query });
  return { results: res?.results || [], meta: res?.meta || null };
}

/**
 * Tickets a reference points to: a ticket id, a protocol number, or an order
 * number (its tickets). Throws BAD_INPUT for an empty reference, NOT_FOUND
 * when nothing matches.
 */
async function resolveTickets(ref) {
  const raw = String(ref ?? "").trim().replace(/^#/, "");
  if (!raw) throw toolError("BAD_INPUT", `Give the ticket's protocol number or the order number. ${TICKET_REF_HINT}`);

  if (UUID.test(raw)) {
    try {
      return [await magaluApi("GET", `/seller/v0/tickets/${encodeURIComponent(raw)}`)];
    } catch (err) {
      if (!isMissing(err)) throw err;
      throw toolError("NOT_FOUND", `No ticket ${raw} on the connected Magalu store.`);
    }
  }

  const protocol = raw.replace(/^(protocolo|protocol)\b[\s:nº°.]*/i, "").replace(/[\s.-]/g, "");
  if (protocol) {
    const byProtocol = await listTickets({ protocol, _limit: 5 });
    if (byProtocol.results.length) return byProtocol.results;
  }
  const code = orderCode(raw);
  if (code) {
    const byOrder = await listTickets({ order__code: code, _limit: 20, _sort: "created_at:desc" });
    if (byOrder.results.length) return byOrder.results;
  }
  throw toolError(
    "NOT_FOUND",
    `No SAC ticket found for ${raw} on the connected Magalu store. Ask for the protocol number ` +
      "shown in the Magalu app (Meus pedidos > the order > atendimento), or the order number.",
  );
}

/** Pick one ticket: the only one, the only open one, or ask which. */
function singleTicket(tickets) {
  if (tickets.length === 1) return tickets[0];
  const open = tickets.filter((t) => !t.closed && t.status !== "closed");
  if (open.length === 1) return open[0];
  throw toolError(
    "PRECONDITION",
    `${tickets.length} tickets match. Ask which one (by protocol number), then call again with it.`,
    { details: { matches: tickets.map(ticketBrief) } },
  );
}

const MESSAGE_PAGE = 50;

/** The ticket's messages, oldest first (newest page of up to 50). */
async function ticketMessages(ticketId) {
  const res = await magaluApi("GET", `/seller/v0/tickets/${encodeURIComponent(ticketId)}/messages`, {
    query: { _limit: MESSAGE_PAGE, _sort: "created_at:desc" },
  });
  const list = res?.results || [];
  return {
    messages: [...list].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
    more: Boolean(res?.meta?.links?.next),
  };
}

const senderLabel = (type) => (type === "channel" ? "magalu" : type || null);

/** Can the customer see this message? (theirs, or written to them, and not blocked) */
function customerVisible(m) {
  const rejected = m?.moderation?.status === "rejected";
  return !rejected && (m?.sender?.type === "customer" || m?.destination === "customer");
}

/**
 * A message as the agent reads it. The seller's team sees every message with
 * its author and moderation; anyone else only the customer-facing ones,
 * without staff names.
 */
function messageView(m, staff) {
  const moderation = m?.moderation?.status;
  return compact({
    from: senderLabel(m?.sender?.type),
    to: senderLabel(m?.destination),
    author: staff ? m?.sender?.owner?.name || null : null,
    text: m?.message,
    at: m?.created_at,
    moderation: staff && moderation && !["approved", "not-moderated"].includes(moderation) ? moderation : null,
    blockedFor: staff && moderation === "rejected" ? m?.moderation?.block_rules : null,
    attachments: (m?.attachments || []).map((a) => a.provided_file_name || a.file_name).filter(Boolean),
  });
}

module.exports = {
  TICKET_REF_HINT,
  TICKET_STATUS,
  statusFilter,
  typeFilter,
  ticketBrief,
  listTickets,
  resolveTickets,
  singleTicket,
  ticketMessages,
  customerVisible,
  messageView,
};
