/**
 * Sales: an order, or a pack (cart) of orders, as the buyer knows it.
 *
 * The buyer sees one "sale/purchase number" in Minhas compras. It can be an
 * order id or a pack id (a cart with several orders), so both are tried.
 *
 * Who may open a sale: Mercado Livre no longer shares the buyer's email or
 * phone with sellers, so the usual email/phone match cannot work. A sale
 * opens for the seller's own team (core's "staff" identity: playground,
 * simulations) or when the person asking gives the sale number AND the
 * buyer's Mercado Livre nickname, matched against the buyer on the sale.
 * The sale number is private to buyer and seller; the nickname alone is
 * public, which is why there is no nickname-only order search for customers.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciamento-de-vendas
 * @see https://developers.mercadolivre.com.br/pt-br/gestao-packs
 */

const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { detectMarketplace } = require("@hay/plugin-sdk/marketplace-orders");
const { mlApi, MlApiError } = require("./client");
const { nicknameOf } = require("./account");
const { toolError, money, compact, numericId, fold } = require("./format");

const MAX_PACK_ORDERS = 10;

const BUYER_NICKNAME_HINT =
  "The buyer's Mercado Livre nickname (apelido), as they gave it. Needed unless your own team " +
  "is asking: the sale only opens when it matches the buyer on the sale.";

const SALE_NUMBER_HINT =
  "The sale (purchase) number the buyer sees in Minhas compras, e.g. 2000003508419013. An order " +
  "id or a pack (cart) id both work.";

function saleNotFound(ref) {
  const other = detectMarketplace(ref);
  if (other && other.id !== "mercado_livre") {
    return toolError(
      "NOT_FOUND",
      `${ref} ${other.matchedBy === "id_pattern" ? "looks like" : "mentions"} a ${other.label} ` +
        `order, not a Mercado Livre sale. ${other.afterSale}`,
      { details: { marketplace: other.id } },
    );
  }
  return toolError(
    "NOT_FOUND",
    `No sale ${ref} on the connected Mercado Livre account. Ask the buyer to copy the number ` +
      "from Minhas compras > the purchase. If they bought on the store's own website, use the " +
      "store's order tools instead. Orders older than 12 months are no longer kept by Mercado Livre.",
  );
}

/** 404 or 403 (not this seller's order) both mean "not a sale of this account". */
function isMissing(err) {
  return err instanceof MlApiError && (err.status === 404 || err.status === 403);
}

async function getOrder(id) {
  return mlApi("GET", `/orders/${encodeURIComponent(id)}`);
}

async function ordersOfPack(packId, known = []) {
  const pack = await mlApi("GET", `/packs/${encodeURIComponent(packId)}`);
  const ids = (pack?.orders || []).map((o) => String(o.id)).slice(0, MAX_PACK_ORDERS);
  const byId = new Map(known.map((o) => [String(o.id), o]));
  const orders = await Promise.all(ids.map((id) => byId.get(id) || getOrder(id)));
  return { pack, orders: orders.length ? orders : known };
}

/**
 * Resolve a sale number to `{ ref, packId, orders, shipmentId, buyerId }`.
 * Throws BAD_INPUT for something that is not a number, NOT_FOUND otherwise.
 */
async function resolveSale(ref) {
  const other = detectMarketplace(ref);
  if (other && other.id !== "mercado_livre") throw saleNotFound(ref);
  const id = numericId(ref);
  if (!id) {
    throw toolError(
      "BAD_INPUT",
      `"${ref}" is not a Mercado Livre sale number (only digits, e.g. 2000003508419013). Ask ` +
        "the buyer for the number shown in Minhas compras.",
    );
  }

  let order = null;
  try {
    order = await getOrder(id);
  } catch (err) {
    if (!isMissing(err)) throw err;
  }

  let orders;
  let packId;
  let shipmentId;
  if (order) {
    packId = order.pack_id ? String(order.pack_id) : null;
    orders = [order];
    if (packId) {
      try {
        const { pack, orders: all } = await ordersOfPack(packId, [order]);
        orders = all;
        shipmentId = pack?.shipment?.id;
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    }
  } else {
    try {
      const { pack, orders: all } = await ordersOfPack(id);
      if (!all.length) throw saleNotFound(ref);
      packId = id;
      orders = all;
      shipmentId = pack?.shipment?.id;
    } catch (err) {
      if (isMissing(err)) throw saleNotFound(ref);
      throw err;
    }
  }

  const first = orders[0];
  return {
    ref: id,
    packId: packId || null,
    orders,
    shipmentId: String(shipmentId || first?.shipping?.id || "") || null,
    buyerId: first?.buyer?.id ? String(first.buyer.id) : null,
  };
}

/** The buyer's nickname: on the order when Mercado Livre still sends it, else /users/{id}. */
async function buyerNickname(sale) {
  const onOrder = sale.orders.find((o) => o?.buyer?.nickname)?.buyer?.nickname;
  if (onOrder) return onOrder;
  if (!sale.buyerId) return null;
  try {
    return await nicknameOf(sale.buyerId);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

const normalizeNickname = (nick) => fold(nick).replace(/^@/, "").replace(/\s+/g, "");

/**
 * Throws PRECONDITION unless the caller is the seller's team, or gave the
 * buyer's nickname and it matches the sale. Never echoes anything from the
 * sale in the error.
 */
async function assertBuyerAccess(extra, sale, givenNickname) {
  if (callerIdentity(extra).trust === "staff") return;
  const given = normalizeNickname(givenNickname);
  if (!given) {
    throw toolError(
      "PRECONDITION",
      "Ask the buyer for their Mercado Livre nickname (apelido) first; the sale can only be " +
        "opened after it matches the buyer on the sale.",
      { details: { reason: "IDENTITY_REQUIRED" } },
    );
  }
  const actual = normalizeNickname(await buyerNickname(sale));
  if (!actual || actual !== given) {
    throw toolError(
      "PRECONDITION",
      "The nickname given does not match the buyer on this sale. Nothing about the sale can be " +
        "shared or changed; do not reveal or hint at any detail of it. Ask the buyer to check the " +
        "sale number and their nickname, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
}

/** True when the caller is the seller's own team. */
function isStaff(extra) {
  return callerIdentity(extra).trust === "staff";
}

const ORDER_STATUS = {
  confirmed: "created, not paid yet",
  payment_required: "waiting for payment",
  payment_in_process: "payment being processed",
  partially_paid: "partially paid",
  paid: "paid",
  partially_refunded: "partially refunded",
  pending_cancel: "cancelled, refund in progress",
  cancelled: "cancelled",
  invalid: "invalidated by Mercado Livre",
};

/** One order in the shape a reply needs. */
function summarizeOrder(order) {
  const payments = (order.payments || []).map((p) =>
    compact({
      id: p.id ? String(p.id) : null,
      status: p.status,
      statusDetail: p.status_detail,
      method: p.payment_method_id,
      installments: p.installments,
      amount: money(p.total_paid_amount ?? p.transaction_amount, p.currency_id),
      refunded: Number(p.transaction_amount_refunded) > 0
        ? money(p.transaction_amount_refunded, p.currency_id)
        : null,
      approvedAt: p.date_approved,
    }),
  );
  const cancel = order.cancel_detail;
  return compact({
    id: String(order.id),
    packId: order.pack_id ? String(order.pack_id) : null,
    createdAt: order.date_created,
    status: order.status,
    statusText: ORDER_STATUS[order.status] || order.status,
    items: (order.order_items || []).map((line) =>
      compact({
        itemId: line.item?.id,
        title: line.item?.title,
        variation: (line.item?.variation_attributes || [])
          .map((a) => `${a.name}: ${a.value_name}`)
          .join(", ") || null,
        sku: line.item?.seller_sku || null,
        quantity: line.quantity,
        unitPrice: money(line.unit_price, line.currency_id || order.currency_id),
      }),
    ),
    total: money(order.total_amount, order.currency_id),
    paid: money(order.paid_amount, order.currency_id),
    payments,
    shipmentId: order.shipping?.id ? String(order.shipping.id) : null,
    delivered: (order.tags || []).includes("delivered")
      ? true
      : (order.tags || []).includes("not_delivered")
        ? false
        : null,
    fraudRisk: (order.tags || []).includes("fraud_risk_detected") || null,
    cancelled: cancel
      ? compact({
          by: cancel.requested_by,
          reason: cancel.description || cancel.code,
          at: cancel.date,
        })
      : null,
  });
}

module.exports = {
  resolveSale,
  saleNotFound,
  buyerNickname,
  assertBuyerAccess,
  isStaff,
  summarizeOrder,
  ORDER_STATUS,
  BUYER_NICKNAME_HINT,
  SALE_NUMBER_HINT,
};
