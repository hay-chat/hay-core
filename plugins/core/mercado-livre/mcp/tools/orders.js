/**
 * Sales and shipments.
 *
 *   mercadolivre_find_orders      GET /orders/search?seller=…            seller's team only
 *   mercadolivre_get_order        /orders/{id} | /packs/{id} + shipment + claims
 *   mercadolivre_track_shipment   /shipments/{id} + carrier + delays + history
 *
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciamento-de-vendas
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciamento-de-envios
 */

const { z } = require("zod");
const { mlApi } = require("../lib/client");
const { getSeller } = require("../lib/account");
const {
  resolveSale,
  assertBuyerAccess,
  buyerNickname,
  isStaff,
  summarizeOrder,
  BUYER_NICKNAME_HINT,
  SALE_NUMBER_HINT,
} = require("../lib/sales");
const { getShipment, getTracking, shipmentBrief } = require("../lib/shipments");
const { claimsOfSale, claimBrief } = require("../lib/claims");
const { ok, fail, toolError, compact, READ } = require("../lib/format");

const SALE_REF = {
  order_id: z.string().describe(SALE_NUMBER_HINT),
  buyer_nickname: z.string().optional().describe(BUYER_NICKNAME_HINT),
};

/** Lenient status words → Mercado Livre order statuses. */
const STATUS_WORDS = {
  paid: ["paid"],
  pago: ["paid"],
  unpaid: ["confirmed", "payment_required", "payment_in_process", "partially_paid"],
  pending: ["confirmed", "payment_required", "payment_in_process", "partially_paid"],
  cancelled: ["cancelled", "pending_cancel"],
  canceled: ["cancelled", "pending_cancel"],
  cancelado: ["cancelled", "pending_cancel"],
  refunded: ["partially_refunded"],
};

function statusFilter(status) {
  if (!status) return undefined;
  const key = String(status).trim().toLowerCase();
  return (STATUS_WORDS[key] || [key]).join(",");
}

/** "2026-11-03" or an ISO date → the API's date filter format. */
function dateFilter(value, endOfDay) {
  if (!value) return undefined;
  const raw = String(value).trim();
  const day = raw.match(/^\d{4}-\d{2}-\d{2}$/) ? raw : null;
  const parsed = day ? null : new Date(raw);
  if (!day && Number.isNaN(parsed?.getTime())) {
    throw toolError("BAD_INPUT", `"${value}" is not a date. Use YYYY-MM-DD, e.g. 2026-11-03.`);
  }
  const date = day || parsed.toISOString().slice(0, 10);
  return `${date}T${endOfDay ? "23:59:59" : "00:00:00"}.000-00:00`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function supportSummary(orders, shipment, claims) {
  const statuses = orders.map((o) => o.status);
  const delivered = shipment?.status === "delivered" || orders.every((o) => (o.tags || []).includes("delivered"));
  const deliveryLimit = shipment?.lead_time?.estimated_delivery_limit?.date;
  return compact({
    isPaid: statuses.every((s) => ["paid", "partially_refunded"].includes(s)),
    isCancelled: statuses.every((s) => ["cancelled", "pending_cancel", "invalid"].includes(s)),
    delivered,
    pastDeliveryLimit:
      !delivered && deliveryLimit ? Date.now() > new Date(deliveryLimit).getTime() : null,
    openClaims: claims ? claims.filter((c) => c.status === "opened").length : null,
    fraudRisk: orders.some((o) => (o.tags || []).includes("fraud_risk_detected")) || null,
  });
}

function registerOrderTools(server) {
  server.registerTool(
    "mercadolivre_find_orders",
    {
      description:
        "Search the seller's Mercado Livre sales (for the seller's own team): by sale number, " +
        "item id or title, or buyer nickname (query), status (paid, unpaid, cancelled…) and " +
        "date range. Newest first, up to 20. Buyers asking about their own purchase must give " +
        "the sale number instead: use mercadolivre_get_order.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Sale number, item id (MLB…), words of the item title or the buyer's nickname."),
        status: z
          .string()
          .optional()
          .describe("paid, unpaid, cancelled, refunded, or a Mercado Livre order status."),
        from: z.string().optional().describe("Created on or after this date (YYYY-MM-DD)."),
        to: z.string().optional().describe("Created on or before this date (YYYY-MM-DD)."),
        limit: z.number().int().min(1).max(20).optional().describe("How many (default 10)."),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        if (!isStaff(extra)) {
          throw toolError(
            "PRECONDITION",
            "Searching the seller's sales is only for the seller's own team. Ask the buyer for " +
              "the sale number shown in Minhas compras and their Mercado Livre nickname, then " +
              "use mercadolivre_get_order.",
          );
        }
        const seller = await getSeller();
        const limit = args.limit || 10;
        const res = await mlApi("GET", "/orders/search", {
          query: {
            seller: seller.id,
            q: args.query?.trim(),
            "order.status": statusFilter(args.status),
            "order.date_created.from": dateFilter(args.from, false),
            "order.date_created.to": dateFilter(args.to, true),
            sort: "date_desc",
            limit,
          },
        });
        const results = res?.results || [];
        const total = Number(res?.paging?.total) || results.length;
        const orders = results.map((o) =>
          compact({ ...summarizeOrder(o), buyerNickname: o.buyer?.nickname || null }),
        );
        return ok({
          total,
          orders,
          summary: total
            ? `${total} sale(s) found${total > orders.length ? `, showing the newest ${orders.length}` : ""}.`
            : "No sales match. Mercado Livre keeps sales for 12 months; try fewer filters.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "mercadolivre_get_order",
    {
      description:
        "Open a Mercado Livre sale by the number the buyer sees (order or cart/pack): items, " +
        "amounts, payment status, shipment status, open claims and a supportSummary (isPaid, " +
        "isCancelled, delivered, pastDeliveryLimit, openClaims). For tracking details use " +
        "mercadolivre_track_shipment; for claims mercadolivre_get_claims.",
      inputSchema: SALE_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const sale = await resolveSale(args.order_id);
        await assertBuyerAccess(extra, sale, args.buyer_nickname);
        const [shipment, claims, nickname] = await Promise.all([
          sale.shipmentId ? getShipment(sale.shipmentId).catch(() => null) : null,
          claimsOfSale(sale).catch(() => null),
          buyerNickname(sale).catch(() => null),
        ]);
        const orders = sale.orders.map(summarizeOrder);
        const summary = supportSummary(sale.orders, shipment, claims);
        const open = (claims || []).filter((c) => c.status === "opened");
        return ok(
          compact({
            saleNumber: sale.ref,
            packId: sale.packId,
            buyerNickname: nickname,
            orders,
            shipment: shipmentBrief(shipment),
            claims: claims ? claims.map(claimBrief) : null,
            supportSummary: summary,
            next: open.length
              ? "There is an open claim: check it with mercadolivre_get_claims before promising anything."
              : !sale.shipmentId
                ? "No Mercado Envios shipment: delivery is arranged between buyer and seller."
                : null,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "mercadolivre_track_shipment",
    {
      description:
        "Where is my order: the Mercado Envios shipment of a sale with status, logistics " +
        "(Full, Coleta, Flex…), tracking number, carrier and tracking link, estimated delivery, " +
        "the date after which the buyer may cancel if it has not arrived, delays and the latest " +
        "status changes. Never returns the buyer's address.",
      inputSchema: SALE_REF,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const sale = await resolveSale(args.order_id);
        await assertBuyerAccess(extra, sale, args.buyer_nickname);
        if (!sale.shipmentId) {
          throw toolError(
            "PRECONDITION",
            `Sale ${sale.ref} has no Mercado Envios shipment: delivery or pickup is arranged ` +
              "directly between buyer and seller. Hand off to the seller's team for details.",
          );
        }
        const tracking = await getTracking(sale.shipmentId);
        const late =
          tracking.status !== "delivered" &&
          tracking.estimatedDelivery &&
          Date.now() - new Date(tracking.estimatedDelivery).getTime() > DAY_MS;
        return ok({
          saleNumber: sale.ref,
          shipment: tracking,
          summary:
            `Shipment ${tracking.id}: ${tracking.statusText}` +
            (tracking.estimatedDelivery ? `, estimated delivery ${tracking.estimatedDelivery}` : "") +
            ".",
          next: late
            ? "Past the estimated delivery date. If deliveryLimit has passed too, the buyer can " +
              "open a claim for a product not received in Minhas compras; offer to hand off to the team."
            : undefined,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerOrderTools, statusFilter, dateFilter };
