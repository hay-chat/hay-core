/**
 * Order tools: rich reads, narrow bounded writes.
 *
 *   yampi_get_order                 GET /orders/{id} | /orders?number=  (+ includes)
 *   yampi_get_order_tracking        GET /orders/{id}/tracking + track code/url on the order
 *   yampi_cancel_order              PUT /orders/{id} {status_id: <cancelled>}   pre-dispatch only
 *   yampi_update_shipping_address   PUT /orders/{id}/addresses/{addressId}      pre-dispatch only
 *   yampi_add_order_note            POST /orders/{id}/comments
 *
 * Docs: https://docs.yampi.com.br/api-reference/pedidos/pedido/atualizar-pedido
 *       https://docs.yampi.com.br/api-reference/pedidos/rastreamento/rastrear-pedido
 *       https://docs.yampi.com.br/api-reference/pedidos/enderecos/atualizar-o-endereco-de-entrega-do-pedido
 *       https://docs.yampi.com.br/api-reference/pedidos/comentarios/criar-comentario-de-pedido
 *       https://docs.yampi.com.br/api-reference/checkout/status-de-pedidos/listar-status-de-pedidos
 *
 * No store-wide free-text order browsing on purpose: a customer-facing agent
 * must only see the orders of the customer it is talking to.
 */

const { z } = require("zod");
const { SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { yampiApi, yampiList, unwrap, rel, YampiApiError } = require("../lib/client");
const {
  ok,
  fail,
  toolError,
  when,
  sortKey,
  digits,
  READ,
  WRITE,
  DESTRUCTIVE,
} = require("../lib/format");
const {
  HOW_TO_REFUND_OTHER,
  resolveOrderFor,
  dispatchState,
  enrichOrder,
  moneyInPlay,
  refundableCardTransaction,
  statusOf,
  addressOf,
} = require("../lib/orders");

/** Prefix on notes and status details the plugin writes, so the merchant can tell them apart. */
const NOTE_PREFIX = "[Support assistant]";

/** What the shopper typed to show the order is theirs; matched against the order by the tool. */
const SHOPPER_IDENTITY = {
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
};

const ORDER_REF = {
  ...SHOPPER_IDENTITY,
  order_number: z
    .string()
    .optional()
    .describe("The order number the customer sees (e.g. 1042 or #1042)."),
  order_id: z
    .string()
    .optional()
    .describe("Internal Yampi order id (from yampi_list_customer_orders). Use when you have it."),
};

/** Refuse once anything may have shipped (status, label, tracking or delivery recorded). */
function assertPreDispatch(order, action) {
  const { preDispatch, reason } = dispatchState(order);
  if (!preDispatch) {
    throw toolError(
      "PRECONDITION",
      `Order #${order.number} can no longer ${action}: ${reason}. Tell the customer, and hand ` +
        "the conversation to the store team if they still need a change.",
    );
  }
}

async function cancelledStatusId() {
  const { items } = await yampiList("/checkout/statuses");
  const status = items.find((s) => s.alias === "cancelled");
  if (!status) {
    throw toolError(
      "PRECONDITION",
      "This Yampi store has no 'cancelled' order status the API can set. Hand the cancellation " +
        "to the store team.",
    );
  }
  return status.id;
}

function registerOrderTools(server) {
  server.registerTool(
    "yampi_get_order",
    {
      description:
        "Get an order by number (or id) with status and status history, items, totals, " +
        "payment (method; Pix code and expiry; boleto link, barcode and due date; card " +
        "refusal reason), shipping address, tracking code and a supportSummary " +
        "(isCancellable, addressChangeable, isPaid, awaitingPayment, cardRefundable). " +
        "One call answers status, payment and cancellation questions. Needs the email or " +
        "phone the customer gave unless they are verified.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        return ok(enrichOrder(order));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "yampi_get_order_tracking",
    {
      description:
        "Get an order's delivery tracking (where-is-my-order): shipping service, tracking " +
        "code and link, estimated delivery and the carrier's event history, newest first. " +
        "hasShipped=false means nothing has been dispatched yet.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        let events = [];
        try {
          const { items } = await yampiList(`/orders/${order.id}/tracking`, {}, { fresh: true });
          events = items
            .slice()
            .sort((a, b) =>
              sortKey(b.date?.date ?? b.date).localeCompare(sortKey(a.date?.date ?? a.date)),
            )
            .slice(0, 20)
            .map((e) => ({
              status: e.status || null,
              location: e.locale || null,
              at: when(e.date?.date ?? e.date),
              delivered: e.delivered === true,
            }));
        } catch (err) {
          // No tracking history yet is a 404 on some stores; anything else is a real failure.
          if (!(err instanceof YampiApiError && err.status === 404)) throw err;
        }
        const status = statusOf(order);
        const delivered = order.delivered === true || events.some((e) => e.delivered);
        return ok({
          id: order.id,
          number: order.number,
          status: status.alias,
          statusName: status.name,
          shippingService: order.shipment_service || null,
          trackCode: order.track_code || null,
          trackUrl: order.track_url || null,
          estimatedDelivery: when(order.date_delivery),
          hasShipped: Boolean(order.track_code) || events.length > 0 || delivered,
          delivered,
          events,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "yampi_cancel_order",
    {
      description:
        "Cancel an order that has not been dispatched (WRITE): only orders awaiting payment, " +
        "paid or in preparation, with no tracking code, shipping label or delivery. Sets the " +
        "order to Yampi's 'cancelled' status with your reason. Cancelling is not a confirmed " +
        "refund: when the customer has paid, pass confirm_paid_cancellation=true, then check " +
        "the payment with yampi_get_order.",
      inputSchema: {
        ...ORDER_REF,
        reason: z
          .string()
          .min(3)
          .max(500)
          .describe("Why the order is cancelled, in a short sentence (saved on the order)."),
        confirm_paid_cancellation: z
          .boolean()
          .optional()
          .describe(
            "Required (true) when the customer's money is captured or held: acknowledges " +
              "that the refund must be checked separately.",
          ),
      },
      annotations: DESTRUCTIVE,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        assertPreDispatch(order, "be cancelled");
        const paid = moneyInPlay(order);
        if (paid && args.confirm_paid_cancellation !== true) {
          throw toolError(
            "PRECONDITION",
            `Order #${order.number} is paid (or the card is authorized). Cancelling does not ` +
              "confirm a refund. Tell the customer the money is handled separately, then " +
              "retry with confirm_paid_cancellation=true.",
          );
        }
        const statusId = await cancelledStatusId();
        const updated = unwrap(
          await yampiApi("PUT", `/orders/${order.id}`, {
            body: { status_id: statusId, status_details: `${NOTE_PREFIX} ${args.reason.trim()}` },
          }),
        );

        let money;
        if (!paid) {
          money = "No payment had been captured, so nothing needs refunding.";
        } else if (refundableCardTransaction(order)) {
          money =
            "Check yampi_get_order: if the card payment still shows as paid, refund it with " +
            "yampi_refund_card_payment.";
        } else {
          money = HOW_TO_REFUND_OTHER;
        }
        return ok({
          status: "CANCELLED",
          id: order.id,
          number: order.number,
          orderStatus: statusOf(updated || {}).alias || "cancelled",
          moneyMovedByThisCall: false,
          detail: money,
          summary: `Order #${order.number} is cancelled.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "yampi_update_shipping_address",
    {
      description:
        "Change where an undispatched order ships (WRITE): only orders with no tracking code, " +
        "shipping label or delivery, and not store pickup. Only the fields you pass change; " +
        "the rest is kept. The shipping cost is not recalculated.",
      inputSchema: {
        ...ORDER_REF,
        receiver: z.string().optional().describe("Recipient name."),
        zip_code: z.string().optional().describe("CEP, e.g. 01404-000."),
        street: z.string().optional().describe("Street (rua / avenida)."),
        number: z.string().optional().describe('House number, e.g. "1500".'),
        complement: z.string().optional().describe("Complement, e.g. apto 104."),
        neighborhood: z.string().optional().describe("Bairro."),
        city: z.string().optional().describe("City."),
        uf: z.string().optional().describe('State code, e.g. "SP".'),
        reference: z.string().optional().describe("Delivery reference point."),
      },
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        const keys = [
          "receiver",
          "zip_code",
          "street",
          "number",
          "complement",
          "neighborhood",
          "city",
          "uf",
          "reference",
        ];
        const changes = {};
        for (const key of keys) {
          if (typeof args[key] === "string" && args[key].trim()) changes[key] = args[key].trim();
        }
        if (!Object.keys(changes).length) {
          throw toolError("BAD_INPUT", "Pass at least one address field to change.");
        }
        if (changes.zip_code) {
          const cep = digits(changes.zip_code);
          if (cep.length !== 8)
            throw toolError("BAD_INPUT", `"${changes.zip_code}" is not a CEP (8 digits).`);
          changes.zip_code = cep;
        }
        if (changes.uf) {
          if (!/^[a-zA-Z]{2}$/.test(changes.uf)) {
            throw toolError("BAD_INPUT", `"${changes.uf}" is not a state code (e.g. SP).`);
          }
          changes.uf = changes.uf.toUpperCase();
        }
        if (changes.number === "0") {
          throw toolError(
            "BAD_INPUT",
            'Yampi does not accept "0" as the number; use "s/n" or ask.',
          );
        }

        const order = await resolveOrderFor(args, extra);
        assertPreDispatch(order, "have its address changed");
        if (rel(order.pickup_address)) {
          throw toolError(
            "PRECONDITION",
            `Order #${order.number} is a store pickup; there is no delivery address to change.`,
          );
        }
        const { items } = await yampiList(`/orders/${order.id}/addresses`, {}, { fresh: true });
        const current = items[0];
        if (!current?.id) {
          throw toolError(
            "PRECONDITION",
            `Order #${order.number} has no delivery address the API can change. Hand it to the store team.`,
          );
        }
        const base = addressOf({ shipping_address: { data: current } });
        const body = {
          receiver: base.receiver,
          zip_code: digits(base.zipcode) || null,
          street: base.street,
          number: base.number,
          complement: base.complement,
          neighborhood: base.neighborhood,
          city: base.city,
          uf: base.uf,
          reference: base.reference,
          ...changes,
        };
        for (const key of Object.keys(body)) if (body[key] == null) delete body[key];
        const missing = [
          "receiver",
          "zip_code",
          "street",
          "number",
          "neighborhood",
          "city",
          "uf",
        ].filter((key) => !body[key]);
        if (missing.length) {
          throw toolError(
            "BAD_INPUT",
            `The new address is incomplete; ask the customer for: ${missing.join(", ")}.`,
          );
        }
        const updated = unwrap(
          await yampiApi("PUT", `/orders/${order.id}/addresses/${encodeURIComponent(current.id)}`, {
            body,
          }),
        );
        const address = addressOf({ shipping_address: { data: updated || body } });
        return ok({
          id: order.id,
          number: order.number,
          shippingAddress: address,
          detail:
            "The delivery address changed. The shipping cost was not recalculated; if the new " +
            "address is in another region, tell the store team.",
          summary: `Order #${order.number} will now ship to ${[address.street, address.number]
            .filter(Boolean)
            .join(", ")} - ${address.city}/${address.uf}.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "yampi_add_order_note",
    {
      description:
        "Add an internal comment to an order for the store team (WRITE). The customer does " +
        "not see it. Use it to leave an audit trail of what was agreed in the conversation.",
      inputSchema: {
        ...ORDER_REF,
        note: z.string().min(1).max(1000).describe("Comment text."),
      },
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrderFor(args, extra);
        const comments = `${NOTE_PREFIX} ${args.note.trim()}`;
        const created = unwrap(
          await yampiApi("POST", `/orders/${order.id}/comments`, { body: { comments } }),
        );
        return ok({
          id: order.id,
          number: order.number,
          commentId: created?.id ?? null,
          comment: comments,
          summary: `Note added to order #${order.number}.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = {
  registerOrderTools,
  ORDER_REF,
  SHOPPER_IDENTITY,
  NOTE_PREFIX,
  assertPreDispatch,
};
