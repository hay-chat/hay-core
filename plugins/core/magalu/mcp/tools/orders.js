/**
 * Orders and deliveries.
 *
 *   magalu_find_orders      GET /seller/v1/orders                       seller's team only
 *   magalu_get_order        GET /seller/v1/orders/{code} + its SAC tickets
 *   magalu_track_delivery   GET /seller/v1/orders/{code} + /deliveries/{id} + /deliveries/{id}/histories
 *
 * The Tracking API (/logistics/v1/shippings/{id}/tracking) is announced as
 * "available soon" and is not used.
 *
 * @see https://developers.magalu.com/docs/apis/orders/ref/seller-v-1-get-order-list
 * @see https://developers.magalu.com/docs/apis/orders/ref/seller-v-1-get-order-by-id
 * @see https://developers.magalu.com/docs/apis/orders/ref/seller-v-1-get-deliveries
 * @see https://developers.magalu.com/docs/apis/orders/ref/seller-v-1-get-deliveries-histories
 */

const { z } = require("zod");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { staleTracking } = require("@hay/plugin-sdk/stale-tracking");
const { magaluApi, isMissing } = require("../lib/client");
const {
  ORDER_CODE_HINT,
  EMAIL_HINT,
  PHONE_HINT,
  orderCode,
  resolveOrder,
  assertOrderAccess,
  deliveryBrief,
  summarizeOrder,
  supportSummary,
  dayHasPassed,
  OPEN_DELIVERY,
} = require("../lib/orders");
const { listTickets, ticketBrief } = require("../lib/tickets");
const { ok, fail, toolError, compact, fold, dateFilter, READ } = require("../lib/format");

const MAX_DELIVERIES = 5;
const MAX_HISTORY = 10;

const ORDER_REF = {
  order_code: z.string().describe(ORDER_CODE_HINT),
  email: z.string().optional().describe(EMAIL_HINT),
  phone: z.string().optional().describe(PHONE_HINT),
};

/** Lenient status words → Magalu order statuses. */
const STATUS_WORDS = {
  new: "new",
  pending: "new",
  unpaid: "new",
  novo: "new",
  pendente: "new",
  approved: "approved",
  paid: "approved",
  aprovado: "approved",
  pago: "approved",
  cancelled: "cancelled",
  canceled: "cancelled",
  cancelado: "cancelled",
  finished: "finished",
  finalizado: "finished",
};

function statusFilter(status) {
  if (!status) return undefined;
  const key = fold(status);
  const mapped = STATUS_WORDS[key];
  if (!mapped) {
    throw toolError(
      "BAD_INPUT",
      `Unknown order status "${status}". Use new (awaiting payment), approved (paid, also ` +
        "invoiced, shipped and delivered orders), cancelled or finished.",
    );
  }
  return mapped;
}

const isStaff = (extra) => callerIdentity(extra).trust === "staff";

/** Open SAC tickets of an order, or null when they cannot be read. */
async function ticketsOfOrder(code) {
  try {
    const { results } = await listTickets({ order__code: code, _limit: 20 });
    return results;
  } catch {
    return null;
  }
}

/** A delivery's full record and its latest status history (newest first). */
async function deliveryDetail(delivery) {
  const [full, history] = await Promise.all([
    magaluApi("GET", `/seller/v1/deliveries/${encodeURIComponent(delivery.id)}`).catch((err) => {
      if (isMissing(err)) return null;
      throw err;
    }),
    magaluApi("GET", `/seller/v1/deliveries/${encodeURIComponent(delivery.id)}/histories`, {
      query: { _limit: MAX_HISTORY, _sort: "created_at:desc" },
    })
      .then((res) => res?.results || [])
      .catch(() => null),
  ]);
  return { delivery: full || delivery, history };
}

function registerOrderTools(server) {
  server.registerTool(
    "magalu_find_orders",
    {
      description:
        "Search the store's Magalu orders (for the seller's own team): by order number, status " +
        "(new, approved, cancelled, finished) and purchase date range. Newest first, up to 20. " +
        "Customers asking about their own order must give the order number instead: use " +
        "magalu_get_order.",
      inputSchema: {
        order_code: z.string().optional().describe("An order number, to check one order."),
        status: z
          .string()
          .optional()
          .describe("new, approved (paid, incl. invoiced/shipped/delivered), cancelled or finished."),
        from: z.string().optional().describe("Bought on or after this date (YYYY-MM-DD)."),
        to: z.string().optional().describe("Bought on or before this date (YYYY-MM-DD)."),
        limit: z.number().int().min(1).max(20).optional().describe("How many (default 10)."),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        if (!isStaff(extra)) {
          throw toolError(
            "PRECONDITION",
            "Searching the store's orders is only for the seller's own team. Ask the customer " +
              "for the order number shown in Meus pedidos and the email used on it, then use " +
              "magalu_get_order.",
          );
        }
        const code = args.order_code ? orderCode(args.order_code) : undefined;
        if (args.order_code && !code) {
          throw toolError("BAD_INPUT", `"${args.order_code}" is not a Magalu order number.`);
        }
        const limit = args.limit || 10;
        const res = await magaluApi("GET", "/seller/v1/orders", {
          query: {
            code,
            status: statusFilter(args.status),
            purchased_at__gte: dateFilter(args.from, false),
            purchased_at__lte: dateFilter(args.to, true),
            _sort: "purchased_at:desc",
            _limit: limit,
          },
        });
        const results = res?.results || [];
        const orders = results.map((o) => {
          const s = summarizeOrder(o);
          return compact({
            code: s.code,
            status: s.status,
            statusText: s.statusText,
            purchasedAt: s.purchasedAt,
            total: s.total,
            customerName: o.customer?.name || null,
            deliveries: (s.deliveries || []).map((d) => compact({ code: d.code, status: d.status })),
          });
        });
        const more = Boolean(res?.meta?.links?.next);
        return ok({
          orders,
          summary: orders.length
            ? `${orders.length} order(s)${more ? ", newest first; more exist, narrow the dates to see them" : ""}.`
            : "No orders match. Try fewer filters or another date range.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "magalu_get_order",
    {
      description:
        "Open a Magalu order by the number the buyer sees in Meus pedidos: items, amounts, " +
        "payment, each delivery (package) with status and delivery deadline, the order's SAC " +
        "tickets and a supportSummary (isPaid, isCancelled, allDelivered, pastDeliveryDeadline, " +
        "openTickets). For a customer, pass the email or phone they used on the order. For " +
        "tracking details use magalu_track_delivery; for a ticket magalu_get_ticket.",
      inputSchema: ORDER_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrder(args.order_code);
        assertOrderAccess(extra, order, { email: args.email, phone: args.phone });
        const tickets = await ticketsOfOrder(order.code);
        const open = tickets ? tickets.filter((t) => !t.closed && t.status !== "closed") : null;
        const summary = supportSummary(order, open ? open.length : null);
        return ok(
          compact({
            order: summarizeOrder(order),
            tickets: tickets ? tickets.map(ticketBrief) : null,
            supportSummary: summary,
            next: open?.length
              ? "There is an open SAC ticket: check it with magalu_get_ticket before promising anything."
              : summary.pastDeliveryDeadline
                ? "A delivery is past its deadline: check magalu_track_delivery and offer to hand off to the team."
                : null,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "magalu_track_delivery",
    {
      description:
        "Where is my order: each delivery (package) of a Magalu order with status, carrier, " +
        "tracking link, ship-by and deliver-by dates, shipped/delivered dates, the latest " +
        "status updates and whether tracking has gone quiet. Never returns the address. For a " +
        "customer, pass the email or phone they used on the order.",
      inputSchema: {
        ...ORDER_REF,
        delivery: z
          .string()
          .optional()
          .describe("A delivery code or id, to track one package of an order that has several."),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await resolveOrder(args.order_code);
        assertOrderAccess(extra, order, { email: args.email, phone: args.phone });
        let deliveries = order.deliveries || [];
        if (args.delivery) {
          const wanted = String(args.delivery).trim();
          deliveries = deliveries.filter((d) => d.id === wanted || d.code === wanted);
          if (!deliveries.length) {
            throw toolError(
              "NOT_FOUND",
              `Order ${order.code} has no delivery ${wanted}. Call again without delivery to see all of them.`,
            );
          }
        }
        if (!deliveries.length) {
          throw toolError(
            "PRECONDITION",
            `Order ${order.code} has no delivery yet (status: ${order.status}). It gets one once ` +
              "the payment is approved.",
          );
        }

        const shown = deliveries.slice(0, MAX_DELIVERIES);
        const details = await Promise.all(shown.map(deliveryDetail));
        const tracked = details.map(({ delivery, history }) => {
          const brief = deliveryBrief(delivery);
          const latest = history?.[0]?.created_at || null;
          const stale = staleTracking({
            shippedAt: brief.shippedAt || brief.postedAt || null,
            lastEventAt: latest,
            deliveredAt: brief.deliveredAt || (delivery.status === "delivered" ? latest : null),
          });
          return compact({
            ...brief,
            pastDeadline: OPEN_DELIVERY(delivery) && dayHasPassed(brief.deliverBy) ? true : null,
            stale: stale.isStale ? compact({ reason: stale.staleReason, days: stale.daysSinceLastUpdate }) : null,
            updates: history
              ? history.map((h) => compact({ at: h.created_at, status: h.description }))
              : null,
          });
        });

        const late = tracked.filter((d) => d.pastDeadline || d.stale);
        const line = (d) =>
          `${d.code || d.id}: ${d.statusText}` +
          (d.deliveredAt ? ` on ${d.deliveredAt.slice(0, 10)}` : d.deliverBy ? `, deliver by ${d.deliverBy}` : "");
        return ok(
          compact({
            orderCode: order.code,
            deliveries: tracked,
            moreDeliveries: deliveries.length > shown.length ? deliveries.length - shown.length : null,
            summary: `Order ${order.code}: ${tracked.map(line).join("; ")}.`,
            next: late.length
              ? "A delivery is late or has had no update for days. If the customer has not received " +
                "it, they can open a request in the Magalu app (Meus pedidos > the order); offer to " +
                "hand off to the team."
              : null,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerOrderTools, statusFilter };
