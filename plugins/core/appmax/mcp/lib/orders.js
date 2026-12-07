/**
 * Shaping Appmax orders, refunds and subscriptions for a support conversation.
 *
 * Order fields: GET /v1/orders/{order_id} → data.{ order, customer, payment, refund }
 * @see https://docs.appmax.com.br/api-reference/orders/consultar-pedido
 * Status values and their meaning:
 * @see https://docs.appmax.com.br/guides/status-pedidos
 * Refund record: GET /v1/refunds/{refund_id} → data.refund
 * @see https://docs.appmax.com.br/api-reference/refunds/consultar-estorno
 * Subscription list item: GET /v1/subscriptions → data.subscriptions[]
 * (money in reais as decimals there, dates dd/mm/aaaa)
 * @see https://docs.appmax.com.br/api-reference/subscriptions/listar-assinaturas
 */

/** What each API status means, worded for the agent. */
const STATUS_MEANING = {
  pendente:
    "Payment pending: card not authorised, Pix not paid, boleto not cleared, or an unpaid boleto that expired.",
  autorizado: "Card authorised by the bank; Appmax's anti-fraud check is still running.",
  aprovado: "Payment approved.",
  integrado: "Payment approved and the order is released to be fulfilled (shipped, for physical goods).",
  pendente_integracao:
    "Payment approved, but the order is held by a data problem on the store's side before fulfilment.",
  pendente_integracao_em_analise:
    "Payment approved and a refund was requested before fulfilment; Appmax is reviewing it by hand.",
  cancelado: "Not paid: the Pix QR code expired or the card was declined. No money was taken.",
  estornado: "Refunded.",
  recusado_por_risco: "Refused by Appmax's anti-fraud check; the payment was reversed.",
  chargeback_em_tratativa: "The cardholder's bank reported a chargeback; the payment was reversed.",
  chargeback_em_disputa: "Chargeback under dispute by Appmax.",
  chargeback_perdido: "Chargeback lost; the payment stays reversed.",
  chargeback_vencido: "Chargeback dispute ended in the store's favour.",
};

/** Paid statuses a refund can be requested on. */
const REFUNDABLE = new Set(["aprovado", "integrado", "pendente_integracao"]);

const METHOD_LABEL = {
  creditcard: "card",
  pix: "pix",
  boleto: "boleto",
  apple_pay: "apple_pay",
  google_pay: "google_pay",
};

/** Centavos (integer) → reais (number with 2 decimals); null stays null. */
function fromCents(cents) {
  const n = Number(cents);
  return Number.isFinite(n) ? Math.round(n) / 100 : null;
}

/** Reais (number) → centavos (integer), or null when not a usable amount. */
function toCents(amount) {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** The emails/phones on an order, for the identity checks. Orders carry no phone. */
function orderIdentity(data) {
  return { emails: [data?.customer?.email].filter(Boolean), phones: [] };
}

/** One order as the agent sees it. No document number, customer id or metadata. */
function shapeOrder(data) {
  const order = data?.order || {};
  const payment = data?.payment || {};
  const refund = data?.refund || {};
  const amounts = order.amounts || {};
  const method = METHOD_LABEL[payment.method] || payment.method || null;
  const shaped = {
    orderId: order.id ?? null,
    status: order.status || null,
    statusMeaning: STATUS_MEANING[order.status] || null,
    currency: "BRL",
    totalPaid: fromCents(order.total_paid),
    subtotal: fromCents(amounts.sub_total),
    shipping: fromCents(amounts.shipping_value),
    discount: fromCents(amounts.discount),
    installmentFee: amounts.installment_fee !== undefined ? fromCents(amounts.installment_fee) : undefined,
    createdAt: order.created_at || null,
    updatedAt: order.updated_at || null,
    customerName: data?.customer?.name || null,
    payment: {
      method,
      paidAt: payment.paid_at || null,
    },
    refundedAt: refund.refunded_at || null,
  };
  if (payment.installments) {
    shaped.payment.installments = payment.installments;
    shaped.payment.installmentAmount = fromCents(payment.installments_amount);
  }
  if (payment.card) {
    shaped.payment.cardBrand = payment.card.brand || null;
    shaped.payment.cardLast4 = String(payment.card.number || "").slice(-4) || null;
  }
  if (payment.pix) {
    shaped.payment.pixCreatedAt = payment.pix.creation_date || null;
    shaped.payment.pixExpiresAt = payment.pix.expiration_date || null;
  }
  return shaped;
}

/** Agent-facing note for a refund state. Never promises a date. */
function refundNote(status, method) {
  if (status === "pending") {
    return (
      "Appmax accepted the refund request and has not confirmed it yet. Tell the customer it is " +
      "being processed; do not say the money has arrived."
    );
  }
  if (status === "approved") {
    return method === "card"
      ? "Appmax approved the refund. When it shows on the card statement depends on the " +
          "customer's card issuer: do not promise a date."
      : "Appmax approved the refund.";
  }
  return "Appmax reports this refund as " + (status || "unknown") + ". Hand off if unsure.";
}

/** One refund record as the agent sees it (no metadata). */
function shapeRefund(refund) {
  return {
    refundId: refund?.id ?? null,
    orderId: refund?.order_id ?? null,
    type: refund?.type === "partial" ? "partial" : "full",
    amount: fromCents(refund?.amount),
    currency: "BRL",
    status: refund?.status || null,
    createdAt: refund?.created_at || null,
  };
}

/** The emails/phones on a subscription, for the identity checks. */
function subscriptionIdentity(sub) {
  return {
    emails: [sub?.customer?.email].filter(Boolean),
    phones: [sub?.customer?.phone].filter(Boolean),
  };
}

/** One subscription as the agent sees it. No address or document. */
function shapeSubscription(sub) {
  const card = sub?.payment?.payment_info || {};
  return {
    subscriptionId: sub?.subscription_id ?? null,
    status: sub?.status || null,
    currency: "BRL",
    value: sub?.value ?? null,
    freight: sub?.freight_value ?? null,
    currentCycle: sub?.current_cycle ?? null,
    nextChargeAt: sub?.next_charge_at || null,
    products: (sub?.products || []).map((p) => ({
      name: p?.name || null,
      quantity: p?.quantity ?? null,
      price: p?.price ?? null,
    })),
    card: card.brand || card.final ? { brand: card.brand || null, last4: card.final || null } : null,
    charges: (sub?.charges || []).map((c) => ({
      cycle: c?.cycle ?? null,
      orderId: c?.order_id ?? null,
      chargedAt: c?.charged_at || null,
      value: c?.value ?? null,
      status: c?.status || null,
    })),
  };
}

module.exports = {
  STATUS_MEANING,
  REFUNDABLE,
  fromCents,
  toCents,
  orderIdentity,
  shapeOrder,
  refundNote,
  shapeRefund,
  subscriptionIdentity,
  shapeSubscription,
};
