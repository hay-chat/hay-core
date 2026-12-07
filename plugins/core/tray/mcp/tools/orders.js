/**
 * Order tools — one rich read, a tracking read, narrow bounded writes.
 *
 *   tray_get_order            GET /orders/{id}/complete
 *   tray_get_order_tracking   GET /orders/{id}/complete (shipping fields only)
 *   tray_cancel_order         PUT /orders/cancel/{id}             not dispatched only; staff or verified owner
 *   tray_update_order_status  GET /orders/statuses + PUT /orders/{id} {Order.status_id}   staff only
 *   tray_add_order_note       PUT /orders/{id} {Order.store_note}  appends; staff or verified owner
 *
 * Writes take only the order number: a typed email/phone opens an order for
 * reading, never for changing it (see getOrderForChange).
 *
 * No store-wide order browsing on purpose: a customer-facing agent must only
 * see the orders of the customer it is talking to.
 */

const { z } = require("zod");
const {
  callerIdentity,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { trayApi, trayList } = require("../lib/client");
const { ok, fail, toolError, fold, text, READ, WRITE, DESTRUCTIVE } = require("../lib/format");
const {
  getOrderFor,
  getOrderForChange,
  statusOf,
  isCancelled,
  shippingOf,
  dispatchReason,
  paymentOf,
  describeOrder,
} = require("../lib/orders");

/** What the shopper typed to show the order is theirs; matched against the order by the tool. */
const ORDER_REF = {
  order_number: z
    .string()
    .describe(
      "The order number the customer sees, e.g. 1167 or #1167 (in Tray it is the order id).",
    ),
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
};

/** Writes identify the order by number only; who may change it comes from the verified caller. */
const ORDER_NUMBER = { order_number: ORDER_REF.order_number };

const MAX_NOTE_LENGTH = 1000;

function assertNotDispatched(order, action) {
  const number = text(order.id);
  if (isCancelled(order)) {
    throw toolError("PRECONDITION", `Order #${number} is already cancelled; cannot ${action}.`);
  }
  if (statusOf(order).type === "closed") {
    throw toolError(
      "PRECONDITION",
      `Order #${number} is closed ("${statusOf(order).name}"); it can no longer ${action}. ` +
        "Hand the conversation to the team.",
    );
  }
  const reason = dispatchReason(order);
  if (reason) {
    throw toolError(
      "PRECONDITION",
      `Order #${number} can no longer ${action}: ${reason}. It has left the store. ` +
        "Offer a return instead, or hand the conversation to the team.",
    );
  }
}

/** Every status the store has defined (merchant-named), paged at Tray's maximum of 50. */
async function listStatuses() {
  const statuses = [];
  for (let page = 1; page <= 5; page++) {
    const { items, total } = await trayList("/orders/statuses", "OrderStatuses", "OrderStatus", {
      limit: 50,
      page,
    });
    statuses.push(...items);
    if (items.length < 50 || statuses.length >= total) break;
  }
  return statuses
    .map((s) => ({ id: text(s.id), name: text(s.status) }))
    .filter((s) => s.id && s.name);
}

/** Exact (accent/case-insensitive) match first, then a unique partial match. */
function matchStatus(statuses, wanted) {
  const target = fold(wanted);
  const exact = statuses.filter((s) => fold(s.name) === target);
  if (exact.length === 1) return exact[0];
  const partial = statuses.filter((s) => fold(s.name).includes(target));
  if (exact.length === 0 && partial.length === 1) return partial[0];
  const candidates = (exact.length ? exact : partial).map((s) => s.name);
  if (candidates.length) {
    throw toolError(
      "BAD_INPUT",
      `"${wanted}" matches several statuses: ${candidates.join(", ")}. Pass the exact one.`,
      { details: { matches: candidates } },
    );
  }
  throw toolError(
    "BAD_INPUT",
    `This store has no status called "${wanted}". Its statuses are: ` +
      `${statuses.map((s) => s.name).join(", ")}.`,
    { details: { statuses: statuses.map((s) => s.name) } },
  );
}

/** Append a timestamped line to the store's internal note (PUT replaces the field). */
async function appendStoreNote(order, line) {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const entry = `[Hay.chat ${stamp} UTC] ${line}`;
  const existing = order.store_note ? String(order.store_note).trimEnd() : "";
  const note = existing ? `${existing}\n${entry}` : entry;
  await trayApi("PUT", `/orders/${text(order.id)}`, { body: { Order: { store_note: note } } });
  return entry;
}

function registerOrderTools(server) {
  server.registerTool(
    "tray_get_order",
    {
      description:
        "Get an order by the number the customer sees: status, items, totals, payment (method, " +
        "paid or not, payment link for unpaid orders), shipping (carrier, tracking code and " +
        "link, estimated delivery), delivery address and a supportSummary (isCancellable, " +
        "isDispatched, isPaid, awaitingPayment). The customer's email or phone must match " +
        "the order unless they are already verified.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await getOrderFor(args, extra);
        return ok(describeOrder(order));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "tray_get_order_tracking",
    {
      description:
        "Where is my order: an order's status, carrier, tracking code and tracking link, " +
        "shipping date, estimated delivery and whether it was delivered. " +
        "trackingCode=null means the store has not dispatched it or recorded tracking yet. " +
        "The customer's email or phone must match the order unless they are already verified.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        // Order numbers are sequential: without this check anyone could walk them.
        const order = await getOrderFor(args, extra);
        const shipping = shippingOf(order);
        let summary;
        if (isCancelled(order)) summary = `Order #${text(order.id)} was cancelled.`;
        else if (shipping.delivered) {
          summary = `Order #${text(order.id)} was delivered${shipping.deliveredOn ? ` on ${shipping.deliveredOn}` : ""}.`;
        } else if (shipping.trackingCode) {
          summary =
            `Order #${text(order.id)} shipped with ${shipping.carrier || "the carrier"}, ` +
            `tracking code ${shipping.trackingCode}` +
            (shipping.trackingUrl ? ` (${shipping.trackingUrl})` : "") +
            (shipping.estimatedDelivery
              ? `, estimated delivery ${shipping.estimatedDelivery}`
              : "") +
            ".";
        } else {
          summary =
            `Order #${text(order.id)} has no tracking code yet (status "${statusOf(order).name}")` +
            (shipping.estimatedDelivery
              ? `; estimated delivery ${shipping.estimatedDelivery}`
              : "") +
            ".";
        }
        return ok({
          orderNumber: text(order.id),
          status: statusOf(order).name,
          ...shipping,
          summary,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "tray_cancel_order",
    {
      description:
        "Cancel an order that has not left the store (WRITE). Only for the verified customer " +
        "the order belongs to, or the store team: a typed email or phone is not enough. " +
        "Refused once it has a tracking code, a shipping date, a shipped/delivered status, or " +
        "is closed. Cancelling does NOT confirm a refund: for a paid order pass " +
        "confirm_paid_cancellation=true after telling the customer the refund is handled by " +
        "the store.",
      inputSchema: {
        ...ORDER_NUMBER,
        reason: z
          .string()
          .optional()
          .describe("Why the customer wants to cancel, in a few words; kept in the order's note."),
        confirm_paid_cancellation: z
          .boolean()
          .optional()
          .describe(
            "Required (true) when the order is paid: acknowledges that cancelling does not " +
              "refund by itself.",
          ),
      },
      annotations: DESTRUCTIVE,
    },
    async (args, extra) => {
      try {
        const order = await getOrderForChange(args, extra);
        assertNotDispatched(order, "be cancelled");
        const number = text(order.id);
        const payment = paymentOf(order);
        if (payment.paid && args.confirm_paid_cancellation !== true) {
          throw toolError(
            "PRECONDITION",
            `Order #${number} is paid (${order.total} BRL via ${payment.method || "the payment provider"}). ` +
              "Cancelling it will not refund it by itself. Tell the customer the store handles " +
              "the refund, then retry with confirm_paid_cancellation=true.",
          );
        }

        await trayApi("PUT", `/orders/cancel/${number}`);

        let noteWarning = null;
        try {
          await appendStoreNote(
            order,
            `Cancelled at the customer's request${args.reason ? `: ${args.reason.trim().slice(0, 300)}` : "."}`,
          );
        } catch {
          noteWarning = "The order was cancelled but the note could not be written.";
        }
        return ok({
          cancelled: true,
          orderNumber: number,
          summary:
            `Order #${number} was cancelled.` +
            (payment.paid
              ? " It was paid: the refund is handled by the store through its payment provider; " +
                "do not tell the customer the money is back."
              : ""),
          next: payment.paid
            ? "Hand the conversation to the team so they process the refund."
            : null,
          ...(noteWarning ? { warning: noteWarning } : {}),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "tray_update_order_status",
    {
      description:
        'Move an order to another of the store\'s statuses, by name (e.g. "A ENVIAR", ' +
        "\"AGUARDANDO PAGAMENTO\"; accents and case don't matter). Lists the store's statuses " +
        "when the name matches none. Store staff only, never on a customer's request: a " +
        "customer cannot mark their own order paid or shipped. Use tray_cancel_order to cancel.",
      inputSchema: {
        ...ORDER_REF,
        status: z.string().describe('Name of the store status to set, e.g. "A ENVIAR".'),
        reason: z.string().optional().describe("Why, in a few words; kept in the order's note."),
      },
      annotations: DESTRUCTIVE,
    },
    async (args, extra) => {
      try {
        if (callerIdentity(extra).trust !== "staff") {
          throw toolError(
            "PRECONDITION",
            "Only the store's team can change an order's status. Tell the customer the team " +
              "will look at it, add a note with tray_add_order_note, or hand the conversation " +
              "to the team.",
          );
        }
        const wanted = String(args.status || "").trim();
        if (!wanted) throw toolError("BAD_INPUT", "Pass the status name to set.");
        const order = await getOrderFor(args, extra);
        const number = text(order.id);
        if (isCancelled(order)) {
          throw toolError(
            "PRECONDITION",
            `Order #${number} is cancelled; its status cannot be changed here. Hand the ` +
              "conversation to the team.",
          );
        }
        const target = matchStatus(await listStatuses(), wanted);
        if (/cancel/.test(fold(target.name))) {
          throw toolError(
            "BAD_INPUT",
            "To cancel an order use tray_cancel_order, which checks it has not shipped.",
          );
        }
        const current = statusOf(order).name;
        if (fold(current) === fold(target.name)) {
          return ok({
            updated: false,
            orderNumber: number,
            status: current,
            summary: `Order #${number} is already "${current}".`,
          });
        }

        await trayApi("PUT", `/orders/${number}`, { body: { Order: { status_id: target.id } } });

        let noteWarning = null;
        try {
          await appendStoreNote(
            order,
            `Status changed from "${current}" to "${target.name}"` +
              (args.reason ? `: ${args.reason.trim().slice(0, 300)}` : "."),
          );
        } catch {
          noteWarning = "The status changed but the note could not be written.";
        }
        return ok({
          updated: true,
          orderNumber: number,
          previousStatus: current,
          status: target.name,
          summary: `Order #${number} moved from "${current}" to "${target.name}".`,
          ...(noteWarning ? { warning: noteWarning } : {}),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "tray_add_order_note",
    {
      description:
        "Add an internal note to an order for the store team (kept in the order's store note; " +
        "earlier notes are kept). Use it to record what the customer asked for. Only for the " +
        "verified customer the order belongs to, or the store team: a typed email or phone " +
        "is not enough.",
      inputSchema: {
        ...ORDER_NUMBER,
        note: z.string().describe("The note, in plain words (max 1000 characters)."),
      },
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        const note = String(args.note || "").trim();
        if (!note) throw toolError("BAD_INPUT", "Pass the note text.");
        if (note.length > MAX_NOTE_LENGTH) {
          throw toolError("BAD_INPUT", `Keep the note under ${MAX_NOTE_LENGTH} characters.`);
        }
        const order = await getOrderForChange(args, extra);
        const entry = await appendStoreNote(order, note);
        return ok({
          added: true,
          orderNumber: text(order.id),
          note: entry,
          summary: `Note added to order #${text(order.id)}.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerOrderTools, matchStatus };
