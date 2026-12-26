/**
 * Shared order helpers: resolve an order by the number the shopper sees, gate
 * it on the shopper's identity (email or phone; a CPF/CNPJ only narrows), read its status
 * history and shipment tracking, and derive the support summary.
 *
 * Loja Integrada REST (https://api-docs.lojaintegrada.com.br/):
 *   GET /v1/pedido/{numero}                       order detail (cliente, itens, pagamentos, envios)
 *   GET /v1/pedido/search?cliente_id=&limit=&offset=   a customer's orders (limit ≤ 50)
 *   GET /v1/situacao_historico/search?numero=     status changes, with who made them
 *   GET /enviali/v2/postage/tracking/{code}       carrier events for Enviali labels
 *   PUT /v1/situacao/pedido/{numero} {codigo}      change the order status
 *
 * The order's id in every path is its number (resource_uri "/api/v1/pedido/165"
 * for numero 165), so there is no separate internal id to resolve.
 */

const { liApi, liList, idFromUri, LojaIntegradaApiError } = require("./client");
const { money, toolError } = require("./format");
const { staleTracking, stalestShipment } = require("@hay/plugin-sdk/stale-tracking");
const {
  callerIdentity,
  assertRecordAccess,
  hasIdentity,
  digits,
} = require("@hay/plugin-sdk/identity");
const { readReturnInstructions } = require("@hay/plugin-sdk/return-instructions");
const { orderNotFoundError, detectMarketplace } = require("@hay/plugin-sdk/marketplace-orders");

/**
 * Every order status ("situação") Loja Integrada documents, with what it means
 * for the shopper. Stores cannot add their own.
 */
const STATUS_MEANING = Object.freeze({
  pedido_efetuado: "Order placed; payment not confirmed yet.",
  aguardando_pagamento: "Waiting for the payment (Pix, boleto or card) to be confirmed.",
  pagamento_em_analise: "The payment is being reviewed by the payment provider.",
  pedido_pago: "Paid; the store has not started preparing it yet.",
  em_producao: "Paid and being made (made-to-order).",
  pedido_em_separacao: "Paid; items are being picked and packed.",
  faturado: "Invoiced (nota fiscal issued); about to be handed to the carrier.",
  pronto_para_retirada: "Ready for the customer to pick up.",
  pedido_enviado: "Shipped; with the carrier.",
  pedido_entregue: "Delivered.",
  cancelamento_solicitado: "The customer asked to cancel; the store has not decided yet.",
  pedido_cancelado: "Cancelled.",
  pagamento_devolvido: "The payment was returned to the customer.",
  pagamento_devolvido_sem_retorno: "The payment was returned without the goods coming back.",
  pedido_chargeback: "The customer's card issuer reversed the payment (chargeback).",
  pagamento_em_disputa: "The payment is in dispute with the payment provider.",
});

/** Statuses in which nothing has left the store and the agent may cancel. */
const CANCELLABLE = new Set([
  "pedido_efetuado",
  "aguardando_pagamento",
  "pagamento_em_analise",
  "pedido_pago",
  "em_producao",
  "pedido_em_separacao",
  "cancelamento_solicitado",
]);

/** Statuses in which a cancellation request may still be recorded (also once invoiced). */
const CANCELLATION_REQUESTABLE = new Set([...CANCELLABLE, "faturado"]);
CANCELLATION_REQUESTABLE.delete("cancelamento_solicitado");

/** Statuses after which the money has been captured. */
const PAID = new Set([
  "pedido_pago",
  "em_producao",
  "pedido_em_separacao",
  "faturado",
  "pronto_para_retirada",
  "pedido_enviado",
  "pedido_entregue",
  "cancelamento_solicitado",
]);

const AWAITING_PAYMENT = new Set([
  "pedido_efetuado",
  "aguardando_pagamento",
  "pagamento_em_analise",
]);
const SHIPPED = new Set(["pedido_enviado", "pedido_entregue"]);

/** Parse what the shopper typed as an order number ("#165", " 165 ") → "165". */
function orderNumberFrom(ref) {
  const wanted = String(ref ?? "")
    .trim()
    .replace(/^(pedido|order)\s*/i, "")
    .replace(/^(n[ºo°.]+|#)\s*/i, "")
    .trim();
  if (/^\d+$/.test(wanted)) return wanted;
  if (detectMarketplace(ref)) {
    throw orderNotFoundError(ref, "Ask for the order number from the store's confirmation email.");
  }
  throw toolError(
    "BAD_INPUT",
    `"${ref}" is not a Loja Integrada order number (digits only, e.g. 1042). Ask the customer ` +
      "for the number in their order confirmation email.",
  );
}

/** GET /v1/pedido/{numero}; NOT_FOUND with next-step guidance. */
async function getOrder(orderNumber) {
  const numero = orderNumberFrom(orderNumber);
  try {
    return await liApi("GET", `/v1/pedido/${numero}`);
  } catch (err) {
    if (err instanceof LojaIntegradaApiError && err.status === 404) {
      throw orderNotFoundError(
        numero,
        `No order with number #${numero}. Ask the customer to check the number on their ` +
          "confirmation email, or list their orders by email with loja_integrada_list_customer_orders.",
      );
    }
    throw err;
  }
}

/** The emails and phones on an order: what a shopper is matched against. */
function orderContacts(order) {
  const c = order.cliente || {};
  return {
    emails: [c.email],
    phones: [c.telefone_celular, c.telefone_principal, c.telefone_comercial],
  };
}

/** A usable CPF (11 digits) or CNPJ (14 digits); placeholders like 999… are not. */
function documentKey(value) {
  const d = digits(value);
  if (d.length !== 11 && d.length !== 14) return null;
  if (/^(\d)\1+$/.test(d)) return null;
  return d;
}

/** The CPF/CNPJ numbers on an order (buyer and delivery address). */
function orderDocuments(order) {
  const c = order.cliente || {};
  const e = order.endereco_entrega || {};
  return [c.cpf, c.cnpj, e.cpf, e.cnpj].map(documentKey).filter(Boolean);
}

/**
 * Gate for a tool that reads or changes one order. Staff and the verified
 * customer the order belongs to pass; otherwise the shopper must have given a
 * matching email or phone (SDK identity rules). A CPF/CNPJ is printed on
 * invoices and boletos, so it never opens an order on its own: when given it
 * must also match, after the email/phone did. Errors never echo anything from
 * the order.
 */
function assertOrderAccess(order, args, extra) {
  const identity = callerIdentity(extra);
  assertRecordAccess(identity, orderContacts(order), { email: args.email, phone: args.phone });
  if (identity.trust === "staff" || !args.cpf) return;
  const given = documentKey(args.cpf);
  if (!given || !orderDocuments(order).includes(given)) {
    throw toolError(
      "PRECONDITION",
      "The CPF/CNPJ given does not match this order. Nothing about the order can be shared " +
        "or changed; do not reveal or hint at any document, email, phone, name or address on " +
        "the order. Ask the customer to confirm the CPF used at checkout, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
}

/**
 * Resolve an order for a tool call and check the caller may see it. A shopper
 * who gave nothing to match is refused before the store is asked, and only
 * staff learn that a number does not exist: everyone else gets the answer an
 * order that does not match them gets.
 */
async function resolveOrderFor(args, extra) {
  const numero = orderNumberFrom(args.order_number);
  const identity = callerIdentity(extra);
  // An empty order matches nobody, so this throws the same refusal a real one would.
  const refuse = () => assertOrderAccess({}, args, extra);
  if (identity.trust === "none" && !hasIdentity(args)) refuse();
  let order;
  try {
    order = await getOrder(numero);
  } catch (err) {
    if (identity.trust !== "staff" && err.code === "NOT_FOUND") refuse();
    throw err;
  }
  assertOrderAccess(order, args, extra);
  return order;
}

/** Status changes, oldest first; [] when the history cannot be read. */
async function getStatusHistory(numero) {
  try {
    const { items } = await liList("/v1/situacao_historico/search", { numero, limit: 50 });
    return items
      .map((h) => ({
        status: h.situacao?.codigo ?? null,
        statusName: h.situacao?.nome ?? null,
        at: h.data ?? null,
        changedBy: h.alterado_por_nome || h.alterado_por || null,
      }))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  } catch (err) {
    console.error(`[loja-integrada] status history lookup failed: ${err.message}`);
    return [];
  }
}

/**
 * Carrier events for a tracking code. Only labels bought through Enviali (Loja
 * Integrada's shipping service) are tracked by the API; anything else returns
 * null and the agent gets the code to check on the carrier's site.
 */
async function getEnvialiTracking(code) {
  try {
    const data = await liApi("GET", `/enviali/v2/postage/tracking/${encodeURIComponent(code)}`);
    const postage = data?.postage;
    if (!postage) return null;
    const events = (postage.tracking_history || [])
      .map((e) => ({
        at: e.timestamp ?? null,
        description: e.description ?? null,
        location: e.location ?? null,
        status: e.status ?? null,
      }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return {
      service: postage.service_name ?? null,
      status: postage.tracking_status ?? null,
      postedAt: postage.date_time ?? null,
      latestEvent: events[0] ?? null,
      events: events.slice(0, 10),
    };
  } catch (err) {
    if (err instanceof LojaIntegradaApiError && err.status === 429) throw err;
    return null;
  }
}

/** One shipment row per `envios` entry, with Enviali events when available. */
async function getShipments(order, { withEvents = true } = {}) {
  const envios = Array.isArray(order.envios) ? order.envios : [];
  return Promise.all(
    envios.map(async (e) => {
      const code = typeof e.objeto === "string" && e.objeto.trim() ? e.objeto.trim() : null;
      const carrier = code && withEvents ? await getEnvialiTracking(code) : null;
      return {
        shipmentId: e.id ?? null,
        method:
          [e.forma_envio?.nome, (e.forma_envio?.tipo || "").trim()].filter(Boolean).join(" ") ||
          null,
        trackingCode: code,
        deliveryDays: e.prazo ?? null,
        shippingCost: money(e.valor),
        carrierTracking: carrier,
      };
    }),
  );
}

function statusOf(order) {
  const s = order.situacao || {};
  return {
    code: s.codigo ?? null,
    name: s.nome ?? null,
    meaning: STATUS_MEANING[s.codigo] ?? null,
    isFinal: Boolean(s.final),
    isCancelled: Boolean(s.cancelado),
  };
}

function isPaid(order) {
  const s = order.situacao || {};
  return !s.cancelado && (Boolean(s.aprovado) || PAID.has(s.codigo));
}

function payments(order) {
  return (order.pagamentos || []).map((p) => ({
    method: p.forma_pagamento?.nome ?? null,
    methodCode: p.forma_pagamento?.codigo ?? null,
    type: p.pagamento_tipo ?? null,
    cardBrand: p.bandeira ?? null,
    installments: p.parcelamento?.numero_parcelas ?? null,
    installmentValue: money(p.parcelamento?.valor_parcela),
    amount: money(p.valor),
    amountPaid: money(p.valor_pago),
    gatewayMessage: p.mensagem_gateway ?? null,
  }));
}

function lineItems(order) {
  return (order.itens || []).map((i) => ({
    name: i.nome ?? null,
    sku: i.sku ?? null,
    quantity: Number(i.quantidade),
    unitPrice: money(i.preco_venda),
    subtotal: money(i.preco_subtotal),
  }));
}

/** The date the order first reached a status, from its history. */
function firstReached(history, codes) {
  return history.find((h) => codes.includes(h.status))?.at ?? null;
}

/** Was anything dispatched? Status, or a tracking code on any shipment. */
function dispatchState(order) {
  const code = order.situacao?.codigo;
  if (SHIPPED.has(code) || code === "pronto_para_retirada") {
    return { dispatched: true, reason: `the order is ${STATUS_MEANING[code] || code}` };
  }
  const tracked = (order.envios || []).find((e) => typeof e.objeto === "string" && e.objeto.trim());
  if (tracked) return { dispatched: true, reason: `tracking code ${tracked.objeto} is recorded` };
  return { dispatched: false, reason: null };
}

function trackingStaleness(shipments, shippedAt, now) {
  const results = shipments
    .filter((s) => s.trackingCode && s.carrierTracking?.status !== "delivered")
    .map((s) =>
      staleTracking({
        shippedAt: s.carrierTracking?.postedAt || shippedAt,
        lastEventAt: s.carrierTracking?.latestEvent?.at || null,
        originCountry: "BR",
        destinationCountry: "BR",
        now,
      }),
    );
  return stalestShipment(results) || staleTracking({ shippedAt: null, originCountry: "BR", now });
}

/** The order as the agent needs it to answer status, payment and shipping questions. */
function enrichOrder(order, { history = [], shipments = [], now = Date.now() } = {}) {
  const status = statusOf(order);
  const { dispatched } = dispatchState(order);
  const address = order.endereco_entrega;
  const shippedAt =
    firstReached(history, ["pedido_enviado"]) ||
    shipments.find((s) => s.carrierTracking?.postedAt)?.carrierTracking.postedAt ||
    null;
  const deliveredAt = firstReached(history, ["pedido_entregue"]);
  return {
    number: order.numero,
    status,
    createdAt: order.data_criacao ?? null,
    updatedAt: order.data_modificacao ?? null,
    paymentDeadline: AWAITING_PAYMENT.has(status.code) ? (order.data_expiracao ?? null) : null,
    customer: {
      name: order.cliente?.nome ?? null,
      email: order.cliente?.email ?? null,
    },
    customerNote: order.cliente_obs ?? null,
    coupon: order.cupom_desconto?.codigo ?? order.cupom_desconto ?? null,
    totals: {
      currency: "BRL",
      subtotal: money(order.valor_subtotal),
      discount: money(order.valor_desconto),
      shipping: money(order.valor_envio),
      total: money(order.valor_total),
    },
    payments: payments(order),
    lineItems: lineItems(order),
    shippingAddress: address
      ? {
          name: address.nome ?? null,
          street: address.endereco ?? null,
          number: address.numero ?? null,
          complement: address.complemento ?? null,
          district: address.bairro ?? null,
          city: address.cidade ?? null,
          state: address.estado ?? null,
          zipcode: address.cep ?? null,
        }
      : null,
    shipments,
    statusHistory: history,
    supportSummary: {
      isPaid: isPaid(order),
      awaitingPayment: AWAITING_PAYMENT.has(status.code),
      isCancellable: CANCELLABLE.has(status.code) && !dispatched,
      cancellationRequestable: CANCELLATION_REQUESTABLE.has(status.code) && !dispatched,
      dispatched,
      shippedAt,
      deliveredAt,
      // The API has no refund endpoint: money goes back through the payment provider.
      refundCanBeExecutedByAgent: false,
      tracking: trackingStaleness(shipments, shippedAt, now),
      returnInstructions: readReturnInstructions(),
    },
  };
}

/** One row of an order list (no personal data beyond what the list returns). */
function summarizeOrder(o) {
  return {
    number: o.numero,
    status: o.situacao?.codigo ?? null,
    statusName: o.situacao?.nome ?? null,
    createdAt: o.data_criacao ?? null,
    total: money(o.valor_total),
    currency: "BRL",
  };
}

/**
 * A customer's most recent orders, newest first. The search has no sort
 * option, so when there are more than one page the last page is read too.
 * `cliente_id` is not among the documented filters of /v1/pedido/search, so
 * every row is checked against the customer (`cliente` is the customer's
 * resource URI) and rows of anyone else are dropped. `total` is the API's
 * count only when every row read belonged to the customer, else null.
 */
async function listOrdersForCustomer(clienteId, limit) {
  const pageSize = 50;
  const owned = (rows) => rows.filter((o) => idFromUri(o.cliente) === String(clienteId));
  const first = await liList("/v1/pedido/search", { cliente_id: clienteId, limit: pageSize });
  let items = first.items;
  if (first.total !== null && first.total > pageSize) {
    const last = await liList("/v1/pedido/search", {
      cliente_id: clienteId,
      limit: pageSize,
      offset: Math.max(0, first.total - pageSize),
    });
    items = last.items;
  }
  const mine = owned(items);
  const filterHonoured =
    mine.length === items.length && owned(first.items).length === first.items.length;
  const sorted = mine.slice().sort((a, b) => Number(b.numero) - Number(a.numero));
  return {
    orders: sorted.slice(0, limit),
    total: filterHonoured ? (first.total ?? items.length) : null,
  };
}

module.exports = {
  STATUS_MEANING,
  CANCELLABLE,
  CANCELLATION_REQUESTABLE,
  orderNumberFrom,
  getOrder,
  orderContacts,
  orderDocuments,
  documentKey,
  assertOrderAccess,
  resolveOrderFor,
  getStatusHistory,
  getShipments,
  dispatchState,
  isPaid,
  enrichOrder,
  summarizeOrder,
  listOrdersForCustomer,
};
