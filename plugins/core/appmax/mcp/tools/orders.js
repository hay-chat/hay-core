/**
 * Order tools: "did my payment go through?", "refund my order", "where is my refund?".
 *
 *   appmax_get_order       GET  /v1/orders/{order_id}
 *     @see https://docs.appmax.com.br/api-reference/orders/consultar-pedido
 *   appmax_refund_order    GET  /v1/orders/{order_id}, POST /v1/orders/refund-request
 *     @see https://docs.appmax.com.br/api-reference/refunds/criar-estorno
 *   appmax_refund_status   GET  /v1/refunds/{refund_id}, GET /v1/orders/{order_id}
 *     @see https://docs.appmax.com.br/api-reference/refunds/consultar-estorno
 *
 * Appmax has no order search: an order is opened by its number, and only for
 * staff, the verified customer of record, or a shopper whose email matches the
 * order's (a CPF never opens one). A refund needs staff or the verified
 * customer of record; a typed email is not enough for a write.
 *
 * The API documents no idempotency key for refunds and reports only the date
 * of a refund on the order, so a refund request is remembered per order in
 * this process and a second one is refused for a day (also after an unclear
 * outcome). Boleto refunds are panel-only.
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  assertRecordAccess,
  assertOwnsRecord,
  NOT_VERIFIED,
  SHOPPER_EMAIL_HINT,
} = require("@hay/plugin-sdk/identity");
const { appmaxApi, AppmaxApiError } = require("../lib/client");
const {
  REFUNDABLE,
  fromCents,
  toCents,
  orderIdentity,
  shapeOrder,
  refundNote,
  shapeRefund,
} = require("../lib/orders");

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

/** How long a refund request on an order blocks another one from this server. */
const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** orderId → { at, refundId } of refund requests made (or possibly made) by this process. */
const recentRefunds = new Map();

const ORDER_ID = z
  .union([z.string(), z.number()])
  .describe('Appmax order number (e.g. 3531 or "#3531"), from the customer\'s order email.');
const EMAIL = z
  .string()
  .optional()
  .describe(
    `${SHOPPER_EMAIL_HINT} Required unless the customer is verified; it must match the order.`,
  );

/** "#3531", " 3531 " or 3531 → "3531"; anything else is BAD_INPUT. */
function orderIdOf(value) {
  const id = String(value ?? "")
    .trim()
    .replace(/^#/, "");
  if (!/^\d{1,12}$/.test(id)) {
    throw toolError("BAD_INPUT", `"${value}" is not an Appmax order number (digits only).`);
  }
  return id;
}

/** GET the order; a 404 becomes a NOT_FOUND that names nothing from the record. */
async function loadOrder(orderId) {
  try {
    const res = await appmaxApi("GET", `/v1/orders/${orderId}`);
    return res?.data || {};
  } catch (err) {
    if (err instanceof AppmaxApiError && err.status === 404) {
      throw toolError(
        "NOT_FOUND",
        `Appmax has no order ${orderId} in this store. Ask the customer to check the number in ` +
          "their order email.",
      );
    }
    throw err;
  }
}

/** Refuse before any request when the caller could never be allowed to see an order. */
function requireSomeIdentity(identity, email) {
  if (identity.trust === "staff" || identity.trust === "verified" || email) return;
  throw toolError(
    "PRECONDITION",
    "Ask the customer for the email used at checkout first; the order can only be opened after " +
      "it matches.",
    { details: { reason: "IDENTITY_REQUIRED" } },
  );
}

function registerOrderTools(server) {
  server.registerTool(
    "appmax_get_order",
    {
      description:
        "Open one Appmax order by its number: status with what it means (pending, approved, " +
        "refunded, chargeback…), payment method, when it was paid, installments and card brand " +
        "with last 4 digits, Pix expiry, amounts in BRL and the refund date. Pass the email the " +
        "customer used at checkout unless they are verified; nothing is shared if it does not " +
        "match. Appmax's API has no tracking code and no Pix code or boleto link to send: for " +
        "those, use the store's own tools or hand off. Appmax cannot search orders by customer.",
      inputSchema: { order_id: ORDER_ID, email: EMAIL },
    },
    async ({ order_id, email }, extra) => {
      try {
        const orderId = orderIdOf(order_id);
        const identity = callerIdentity(extra);
        requireSomeIdentity(identity, email);
        const data = await loadOrder(orderId);
        assertRecordAccess(identity, orderIdentity(data), { email });
        return ok(shapeOrder(data));
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "appmax_refund_order",
    {
      description:
        "Ask Appmax to refund a paid card or Pix order, in full (no amount) or in part, never " +
        "more than was paid. Only for staff or the verified customer the order belongs to. " +
        "Boleto orders cannot be refunded through the API (the store team refunds them in the " +
        "Appmax panel with the customer's bank details): hand off. An order already refunded, " +
        "under chargeback or not paid is refused. Appmax answers status=pending first: tell the " +
        "customer it is being processed, then follow it with appmax_refund_status. A second " +
        "refund on the same order within a day is refused (RECENT_REFUND_REQUEST); on an " +
        "OUTCOME_UNKNOWN error, check the order with appmax_get_order and hand off, do not retry.",
      inputSchema: {
        order_id: ORDER_ID,
        amount: z
          .number()
          .positive()
          .optional()
          .describe("Amount to refund in BRL (e.g. 49.90). Omit to refund the whole order."),
      },
    },
    async ({ order_id, amount }, extra) => {
      try {
        const orderId = orderIdOf(order_id);
        const identity = callerIdentity(extra);
        if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
        const data = await loadOrder(orderId);
        assertOwnsRecord(identity, orderIdentity(data));

        const order = shapeOrder(data);
        if (order.payment.method === "boleto") {
          throw toolError(
            "PRECONDITION",
            "Appmax only refunds boleto orders from its panel, where the store team enters the " +
              "customer's bank details. Nothing was refunded: hand off to the team.",
            { details: { reason: "BOLETO_PANEL_ONLY" } },
          );
        }
        if (order.refundedAt || order.status === "estornado") {
          throw toolError(
            "PRECONDITION",
            "This order already has a refund on Appmax. Nothing was refunded; hand off if the " +
              "customer expects more.",
            { details: { reason: "ALREADY_REFUNDED", refundedAt: order.refundedAt } },
          );
        }
        if (order.status === "pendente_integracao_em_analise") {
          throw toolError(
            "PRECONDITION",
            "A refund was already requested on this order and Appmax is reviewing it.",
            { details: { reason: "REFUND_IN_REVIEW" } },
          );
        }
        if (String(order.status || "").startsWith("chargeback")) {
          throw toolError(
            "PRECONDITION",
            "This order is under a chargeback; it cannot be refunded. Hand off.",
            { details: { reason: "DISPUTE_OPEN" } },
          );
        }
        if (!REFUNDABLE.has(order.status)) {
          throw toolError(
            "PRECONDITION",
            `This order is "${order.status}", so there is no approved payment to refund. ` +
              "Hand off if the customer says they were charged.",
            { details: { reason: "NOT_PAID", status: order.status } },
          );
        }

        const paidCents = toCents(order.totalPaid);
        if (!paidCents || paidCents <= 0) {
          throw toolError(
            "PRECONDITION",
            "Appmax reports no paid amount on this order. Nothing was refunded; hand off.",
            { details: { reason: "NOT_PAID" } },
          );
        }
        const requestedCents = amount === undefined ? paidCents : toCents(amount);
        if (!requestedCents || requestedCents <= 0) {
          throw toolError("BAD_INPUT", "The refund amount must be a positive number in BRL.");
        }
        if (requestedCents > paidCents) {
          throw toolError(
            "PRECONDITION",
            `The order was paid BRL ${fromCents(paidCents).toFixed(2)}; a refund cannot be more.`,
            { details: { reason: "OVER_REFUND", totalPaid: fromCents(paidCents) } },
          );
        }

        const previous = recentRefunds.get(orderId);
        if (previous && Date.now() - previous.at < REPEAT_WINDOW_MS) {
          throw toolError(
            "PRECONDITION",
            "A refund was already requested on this order today" +
              (previous.refundId ? ` (refund ${previous.refundId})` : " and its outcome was unclear") +
              ". Nothing was refunded. Check it with appmax_refund_status or hand off to the team.",
            { details: { reason: "RECENT_REFUND_REQUEST", refundId: previous.refundId } },
          );
        }

        const full = requestedCents === paidCents;
        const body = full
          ? { order_id: Number(orderId), type: "total" }
          : { order_id: Number(orderId), type: "partial", value: requestedCents };
        let res;
        try {
          res = await appmaxApi("POST", "/v1/orders/refund-request", { body });
        } catch (err) {
          // It may have gone through: block a blind retry.
          if (err?.code === "OUTCOME_UNKNOWN") {
            recentRefunds.set(orderId, { at: Date.now(), refundId: null });
          }
          throw err;
        }
        const refund = shapeRefund(res?.data?.refund || {});
        recentRefunds.set(orderId, { at: Date.now(), refundId: refund.refundId });
        return ok({
          orderId: order.orderId,
          method: order.payment.method,
          refund: {
            ...refund,
            orderId: refund.orderId ?? order.orderId,
            type: full ? "full" : "partial",
            amount: refund.amount ?? fromCents(requestedCents),
          },
          note: refundNote(refund.status || "pending", order.payment.method),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "appmax_refund_status",
    {
      description:
        "Check an Appmax refund by its refund id (from appmax_refund_order): pending or " +
        "approved, amount, full or partial, when it was requested, plus the order's current " +
        "status, with a note on what to tell the customer. Pass the email used at checkout " +
        "unless the customer is verified; nothing is shared if it does not match the order.",
      inputSchema: {
        refund_id: z
          .union([z.string(), z.number()])
          .describe("Appmax refund id returned by appmax_refund_order."),
        email: EMAIL,
      },
    },
    async ({ refund_id, email }, extra) => {
      try {
        const refundId = String(refund_id ?? "").trim();
        if (!/^\d{1,12}$/.test(refundId)) {
          throw toolError("BAD_INPUT", `"${refund_id}" is not an Appmax refund id (digits only).`);
        }
        const identity = callerIdentity(extra);
        requireSomeIdentity(identity, email);
        let res;
        try {
          res = await appmaxApi("GET", `/v1/refunds/${refundId}`);
        } catch (err) {
          if (err instanceof AppmaxApiError && err.status === 404) {
            throw toolError("NOT_FOUND", `Appmax has no refund ${refundId} in this store.`);
          }
          throw err;
        }
        const refund = shapeRefund(res?.data?.refund || {});
        if (refund.orderId === null) {
          throw toolError("NOT_FOUND", `Appmax returned no order for refund ${refundId}.`);
        }
        const data = await loadOrder(orderIdOf(refund.orderId));
        assertRecordAccess(identity, orderIdentity(data), { email });
        const order = shapeOrder(data);
        return ok({
          ...refund,
          orderStatus: order.status,
          orderStatusMeaning: order.statusMeaning,
          refundedAt: order.refundedAt,
          note: refundNote(refund.status, order.payment.method),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

/** Tests only: forget the refund requests this process made. */
function resetRecentRefunds() {
  recentRefunds.clear();
}

module.exports = { registerOrderTools, resetRecentRefunds };
