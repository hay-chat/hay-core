/**
 * Order tools: rich reads, narrow bounded writes.
 *
 *   vtex_get_order           GET order (+ CL contacts when the email is an alias)
 *   vtex_get_order_tracking  packages: invoices, tracking, carrier events, delivery promise
 *   vtex_cancel_order        POST /api/oms/pvt/orders/{id}/cancel        (OMS › Cancel order)
 *   vtex_add_order_note      POST /api/oms/pvt/orders/{id}/interactions  (Checkout › Orders Full Access)
 *
 * Every tool takes the order number as the customer gives it and checks the
 * caller may see the order (verified customer, or matching email/phone; a
 * CPF/CNPJ only narrows) before anything is returned or changed.
 */

const { z } = require("zod");
const { SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { toolError, isToolError } = require("@hay/plugin-sdk/tool-errors");
const { vtexApi } = require("../lib/client");
const { ok, fail, text } = require("../lib/format");
const {
  resolveOrder,
  assertOrderAccess,
  packagesOf,
  deliveryOf,
  cancelBlocker,
  shapeOrder,
  statusLabel,
  CANCELLED_STATUSES,
  CANCEL_REQUESTED_STATUSES,
} = require("../lib/orders");

/** Who the interaction log says wrote the note. */
const NOTE_SOURCE = "AI support agent";
const MAX_NOTE_LENGTH = 2000;

const ORDER_REF = {
  order_number: z
    .string()
    .describe(
      "Order number the customer gave, e.g. 1234567890123-01, or its short sequence number " +
        "(e.g. 501456).",
    ),
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
  document: z
    .string()
    .optional()
    .describe(
      "Optional CPF or CNPJ the customer gave (any formatting). Checked in addition to the " +
        "email or phone, never instead.",
    ),
};

/** When one checkout became several orders, say so and list them; nothing else happens. */
function ambiguous(matches) {
  return ok({
    found: false,
    ambiguous: true,
    matches,
    message:
      "This number is one checkout that was split into several orders (different sellers or " +
      "delivery types). Ask the customer which order they mean, or call this tool again with " +
      "each orderId.",
  });
}

async function loadOrder(args, extra) {
  const resolved = await resolveOrder(args.order_number);
  if (resolved.matches) return resolved;
  await assertOrderAccess(resolved.order, extra, args);
  return resolved;
}

const BLOCKER_MESSAGES = {
  ALREADY_CANCELLED: (ref) => `Order ${ref} is already cancelled. There is nothing to cancel.`,
  CANCELLATION_ALREADY_REQUESTED: (ref) =>
    `A cancellation of order ${ref} is already waiting for the seller's decision. Tell the ` +
    "customer the store will confirm it; do not request it again.",
  INVOICED: (ref) =>
    `Order ${ref} has already been invoiced, so VTEX cannot cancel it. Offer a return instead, ` +
    "or hand the conversation to the team.",
  INCOMPLETE_ORDER: (ref) =>
    `Order ${ref} is incomplete (the checkout never finished), and VTEX cannot cancel ` +
    "incomplete orders. No payment was taken for it.",
};

function registerOrderTools(server) {
  server.tool(
    "vtex_get_order",
    "Open an order by the number the customer gave: status in plain words, items, totals, " +
      "payments (with the boleto/Pix link when unpaid), shipping address, delivery promise, " +
      "invoices with tracking, return invoices and a supportSummary (isCancellable + why not, " +
      "isPaid, isInvoiced, isDelivered, stale tracking). One call answers where-is-my-order, " +
      "payment and cancellation questions. Needs the customer's email or phone on the order " +
      "unless they are verified.",
    ORDER_REF,
    async (args, extra) => {
      try {
        const { order, matches } = await loadOrder(args, extra);
        if (matches) return ambiguous(matches);
        return ok(shapeOrder(order));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "vtex_get_order_tracking",
    "Where is my order: the order's invoices (nota fiscal number, key and link), carrier, " +
      "tracking number and link, last carrier event, whether it was delivered, the delivery " +
      "estimate, and a stale flag when the parcel has not moved for too long. An empty " +
      "shipments list means nothing has been invoiced or shipped yet.",
    ORDER_REF,
    async (args, extra) => {
      try {
        const { order, matches } = await loadOrder(args, extra);
        if (matches) return ambiguous(matches);
        const { shipments, returns } = packagesOf(order);
        return ok({
          orderId: order.orderId,
          status: order.status,
          statusLabel: statusLabel(order.status),
          delivery: deliveryOf(order),
          shipments,
          returns,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "vtex_cancel_order",
    "Cancel an order that has not been invoiced yet (WRITE). Refuses invoiced, already " +
      "cancelled and incomplete orders, and orders whose cancellation is already pending. VTEX " +
      "may cancel at once or record a cancellation request for the seller; the result says " +
      "which. Confirm with the customer before calling.",
    {
      ...ORDER_REF,
      reason: z
        .string()
        .optional()
        .describe('Why the customer wants to cancel, e.g. "Bought the wrong size".'),
    },
    async (args, extra) => {
      try {
        const { order, matches } = await loadOrder(args, extra);
        if (matches) return ambiguous(matches);
        const ref = order.orderId;
        const { shipments } = packagesOf(order);
        const blocker = cancelBlocker(order, shipments);
        if (blocker) {
          throw toolError("PRECONDITION", BLOCKER_MESSAGES[blocker](ref), {
            details: { reason: blocker, status: order.status },
          });
        }

        let receipt;
        try {
          receipt = await vtexApi("POST", `/api/oms/pvt/orders/${encodeURIComponent(ref)}/cancel`, {
            body: { reason: text(args.reason) ?? "Customer asked support to cancel the order" },
          });
        } catch (err) {
          if (isToolError(err) && err.code === "BAD_INPUT") {
            throw toolError(
              "PROVIDER_REFUSED",
              `VTEX refused to cancel order ${ref}: ${err.details?.reason || err.message}. ` +
                "Hand the conversation to the team.",
              { details: err.details },
            );
          }
          throw err;
        }

        let status = null;
        try {
          const after = await vtexApi("GET", `/api/oms/pvt/orders/${encodeURIComponent(ref)}`);
          status = after?.status ?? null;
        } catch (err) {
          console.error(`[vtex] re-reading order after cancel failed: ${err.message}`);
        }

        const base = { orderId: ref, orderStatus: status, receipt: receipt?.receipt ?? null };
        if (CANCELLED_STATUSES.has(status)) {
          return ok({
            ...base,
            outcome: "CANCELLED",
            summary:
              `Order ${ref} is cancelled. Any payment is cancelled or refunded by VTEX's payment ` +
              "flow through the store's payment provider; card refunds can take a few days to " +
              "show on the statement.",
          });
        }
        if (CANCEL_REQUESTED_STATUSES.has(status)) {
          return ok({
            ...base,
            outcome: "CANCELLATION_REQUESTED",
            summary:
              `VTEX recorded the cancellation request for order ${ref}. The seller still has to ` +
              "accept it; the customer is notified when they do.",
          });
        }
        return ok({
          ...base,
          outcome: "SUBMITTED",
          summary:
            `VTEX accepted the cancellation of order ${ref}. The order status can take a few ` +
            "minutes to change; check it again with vtex_get_order before promising a refund.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "vtex_add_order_note",
    "Add a note to the order's interaction log in VTEX (WRITE), e.g. what the customer asked " +
      "for or what was promised. The note is internal: the customer does not see it.",
    {
      ...ORDER_REF,
      note: z.string().describe("The note, in plain words."),
    },
    async (args, extra) => {
      try {
        const message = text(args.note);
        if (!message) throw toolError("BAD_INPUT", "Pass the note to add.");
        if (message.length > MAX_NOTE_LENGTH) {
          throw toolError(
            "BAD_INPUT",
            `The note is too long (${message.length} characters); keep it under ${MAX_NOTE_LENGTH}.`,
          );
        }
        const { order, matches } = await loadOrder(args, extra);
        if (matches) return ambiguous(matches);
        await vtexApi(
          "POST",
          `/api/oms/pvt/orders/${encodeURIComponent(order.orderId)}/interactions`,
          { body: { source: NOTE_SOURCE, message } },
        );
        return ok({
          orderId: order.orderId,
          added: true,
          summary: `Note added to order ${order.orderId}.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerOrderTools, ORDER_REF };
