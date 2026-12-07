/**
 * Shared order helpers: resolve an order by the number the shopper sees, gate it
 * on the shopper's identity (email or phone; a CPF/CNPJ only narrows), read its
 * status names, history, tracking and invoice, and derive the support summary.
 *
 * Wake Commerce public API (https://wakecommerce.readme.io/), all GET:
 *   /pedidos/{pedidoId}                       order (usuario, itens, pagamento, frete, endereços)
 *   /pedidos?listaPedidosIds=1,2,3            several orders in one call (max 50)
 *   /pedidos/{pedidoId}/historicoSituacao     { situacoes: [{ situacaoPedidoId, nome, dataAtualizacao }] }
 *   /pedidos/{pedidoId}/rastreamento          tracking code + nota fiscal (camposAdicionais=DataEstimadaEntrega)
 *   /situacoesPedido                          the store's status names (stores name their own)
 *   /formasPagamento                          the store's payment method names
 *
 * The order's id in every path is the number the shopper sees (pedidoId).
 */

const { wakeGet, WakeApiError } = require("./client");
const { money, text, fold, toolError } = require("./format");
const { staleTracking, stalestShipment } = require("@hay/plugin-sdk/stale-tracking");
const { callerIdentity, assertRecordAccess, digits } = require("@hay/plugin-sdk/identity");
const { orderNotFoundError, detectMarketplace } = require("@hay/plugin-sdk/marketplace-orders");

/** Parse what the shopper typed as an order number ("#2042", "pedido 2042") → "2042". */
function orderIdFrom(ref) {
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
    `"${ref}" is not a Wake Commerce order number (digits only, e.g. 2042). Ask the customer ` +
      "for the number in their order confirmation email.",
  );
}

/** GET /pedidos/{id}; NOT_FOUND with next-step guidance. */
async function getOrder(ref) {
  const id = orderIdFrom(ref);
  try {
    return await wakeGet(`/pedidos/${id}`);
  } catch (err) {
    if (err instanceof WakeApiError && err.notFound) {
      throw orderNotFoundError(
        id,
        `No order with number ${id}. Ask the customer to check the number on their ` +
          "confirmation email, or list their orders with wake_list_customer_orders.",
      );
    }
    throw err;
  }
}

/** The emails and phones on an order: what a shopper is matched against. */
function orderContacts(order) {
  const u = order.usuario || {};
  return {
    emails: [u.email],
    phones: [u.telefoneCelular, u.telefoneResidencial, u.telefoneComercial],
  };
}

/** A usable CPF (11 digits) or CNPJ (14 digits); placeholders like 000… are not. */
function documentKey(value) {
  const d = digits(value);
  if (d.length !== 11 && d.length !== 14) return null;
  if (/^(\d)\1+$/.test(d)) return null;
  return d;
}

/** The CPF/CNPJ numbers of the order's buyer. */
function orderDocuments(order) {
  const u = order.usuario || {};
  return [u.cpf, u.cnpj].map(documentKey).filter(Boolean);
}

/**
 * Gate for a tool that reads one order. Staff and the verified customer the
 * order belongs to pass; otherwise the shopper must have given a matching email
 * or phone (SDK identity rules). A CPF/CNPJ is printed on invoices and boletos,
 * so it never opens an order on its own: when given it must also match, after
 * the email/phone did. Errors never echo anything from the order.
 */
function assertOrderAccess(order, args, extra) {
  const identity = callerIdentity(extra);
  assertRecordAccess(identity, orderContacts(order), { email: args.email, phone: args.phone });
  if (identity.trust === "staff" || !args.cpf) return;
  const given = documentKey(args.cpf);
  if (!given || !orderDocuments(order).includes(given)) {
    throw toolError(
      "PRECONDITION",
      "The CPF/CNPJ given does not match this order. Nothing about the order can be shared; " +
        "do not reveal or hint at any document, email, phone, name or address on the order. " +
        "Ask the customer to confirm the CPF used at checkout, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
}

/** Resolve an order for a tool call and check the caller may see it. */
async function resolveOrderFor(args, extra) {
  const order = await getOrder(args.order_number);
  assertOrderAccess(order, args, extra);
  return order;
}

/** Best-effort id → name lookup for a store list; {} when the token cannot read it. */
function cachedLookup(path, idKey, project) {
  let cache = null;
  return async () => {
    if (cache) return cache;
    try {
      const rows = await wakeGet(path);
      const map = {};
      for (const row of Array.isArray(rows) ? rows : []) map[row[idKey]] = project(row);
      cache = map;
      return map;
    } catch (err) {
      console.error(`[wake] ${path} lookup failed: ${err.message}`);
      return {};
    }
  };
}

const statusNames = cachedLookup("/situacoesPedido", "situacaoPedidoId", (s) => ({
  name: text(s.nome),
  description: text(s.descricao),
}));

const paymentMethodNames = cachedLookup(
  "/formasPagamento",
  "formaPagamentoId",
  (f) => text(f.nomeExibicao) || text(f.nome),
);

/** A real timestamp, or null (Wake fills unset dates with 0001-01-01). */
function validDate(value) {
  if (typeof value !== "string" || !value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) && new Date(value).getUTCFullYear() > 1900 ? value : null;
}

/** Status changes, oldest first; [] when the history cannot be read. */
async function getStatusHistory(id) {
  try {
    const data = await wakeGet(`/pedidos/${id}/historicoSituacao`);
    return (Array.isArray(data?.situacoes) ? data.situacoes : [])
      .map((h) => ({ statusId: h.situacaoPedidoId ?? null, status: text(h.nome), at: validDate(h.dataAtualizacao) }))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  } catch (err) {
    if (err instanceof WakeApiError && err.status === 429) throw err;
    console.error(`[wake] status history lookup failed: ${err.message}`);
    return [];
  }
}

/**
 * Tracking and invoice rows of an order. The reference documents one object; a
 * list is accepted too. Returns [] when the order has none yet, and null when
 * the tracking could not be read (e.g. the token lacks permission).
 */
async function getShipments(id) {
  let data;
  try {
    data = await wakeGet(`/pedidos/${id}/rastreamento`, { camposAdicionais: "DataEstimadaEntrega" });
  } catch (err) {
    if (err instanceof WakeApiError && err.notFound) return [];
    if (err instanceof WakeApiError && err.status === 429) throw err;
    console.error(`[wake] tracking lookup failed: ${err.message}`);
    return null;
  }
  const rows = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  return rows
    .map((r) => ({
      carrier: text(r.transportadora),
      service: text(r.cotacaoFilha?.nome),
      trackingCode: text(r.rastreamento),
      trackingUrl: text(r.urlRastreamento) || text(r.urlRastreamentoContratofrete),
      shippedAt: validDate(r.dataEnviado),
      deliveredAt: validDate(r.dataEntrega),
      estimatedDelivery: validDate(r.dataEstimadaEntrega),
      invoice: text(r.notaFiscal)
        ? {
            number: text(r.notaFiscal),
            series: text(r.serieNF),
            accessKey: text(r.chaveAcessoNFE),
            url: text(r.urlNFE),
          }
        : null,
    }))
    .filter((s) => s.trackingCode || s.trackingUrl || s.shippedAt || s.invoice);
}

function statusOf(order, names) {
  const id = order.situacaoPedidoId ?? null;
  const known = names[id] || {};
  return { id, name: known.name ?? null, description: known.description ?? null };
}

function isCancelled(status) {
  return /cancel/.test(fold(status.name));
}

/** Payments as the shopper sees them. Card numbers, tokens and CVVs never leave. */
function payments(order, methodNames, { awaitingPayment }) {
  return (order.pagamento || []).map((p) => {
    const card = Array.isArray(p.cartaoCredito) ? p.cartaoCredito[0] : null;
    return {
      method: methodNames[p.formaPagamentoId] ?? null,
      methodId: p.formaPagamentoId ?? null,
      installments: p.numeroParcelas ?? null,
      installmentValue: money(p.valorParcela),
      interest: money(p.valorJuros),
      discount: money(p.valorDesconto),
      total: money(p.valorTotal),
      cardBrand: text(card?.bandeira),
      // Only while the order waits for payment: the shopper may ask for the boleto or Pix again.
      boleto: awaitingPayment && text(p.boleto?.urlBoleto)
        ? { url: text(p.boleto.urlBoleto), barcode: text(p.boleto.codigoDeBarras) }
        : null,
      pix: awaitingPayment && text(p.pix?.qrCode)
        ? { copyPaste: text(p.pix.qrCode), expiresAt: validDate(p.pix.qrCodeExpiracao) }
        : null,
    };
  });
}

function lineItems(order) {
  return (order.itens || []).map((i) => ({
    name: text(i.nome),
    sku: text(i.sku),
    quantity: Number(i.quantidade),
    unitPrice: money(i.precoPor ?? i.precoVenda),
    total: money(i.valorItem),
    options: (i.atributos || [])
      .map((a) => [text(a.produtoVarianteAtributoNome), text(a.produtoVarianteAtributoValor)].filter(Boolean).join(": "))
      .filter(Boolean),
    isGift: Boolean(i.isBrinde),
  }));
}

function deliveryAddress(order) {
  const list = Array.isArray(order.pedidoEndereco) ? order.pedidoEndereco : [];
  const a = list.find((e) => fold(e.tipo) === "entrega") || list[0];
  if (!a) return null;
  return {
    name: text(a.nome),
    street: text(a.logradouro) || text(a.endereco),
    number: text(a.numero),
    complement: text(a.complemento),
    district: text(a.bairro),
    city: text(a.cidade),
    state: text(a.estado),
    zipcode: text(a.cep),
  };
}

function shippingMethod(order) {
  const f = order.frete || {};
  const pickup = Number(order.retiradaLojaId || f.retiradaLojaId) > 0;
  return {
    method: text(f.servico?.nome) || text(f.freteContrato),
    carrier: text(f.servico?.transportadora),
    deliveryTime: text(f.prazoEnvioTexto) || (f.prazoEnvio ? `${f.prazoEnvio} days` : null),
    storePickup: pickup,
    scheduled: validDate(f.agendamento?.de)
      ? { from: validDate(f.agendamento.de), to: validDate(f.agendamento.ate) }
      : null,
  };
}

/**
 * Support flags. Store owners name their own statuses, so dates and tracking
 * decide first; the status name is only read for "cancel".
 */
function supportSummary(order, status, shipments, now) {
  const cancelled = isCancelled(status);
  const paidAt = validDate(order.dataPagamento);
  const list = shipments || [];
  const deliveredAt = list.find((s) => s.deliveredAt)?.deliveredAt ?? null;
  const shippedAt = list.find((s) => s.shippedAt)?.shippedAt ?? null;
  const dispatched = Boolean(deliveredAt || shippedAt || list.some((s) => s.trackingCode));
  const tracking =
    stalestShipment(
      list
        .filter((s) => s.trackingCode && !s.deliveredAt)
        .map((s) =>
          staleTracking({ shippedAt: s.shippedAt, originCountry: "BR", destinationCountry: "BR", now }),
        ),
    ) || staleTracking({ shippedAt: null, originCountry: "BR", now });
  return {
    isCancelled: cancelled,
    isPaid: Boolean(paidAt) && !cancelled,
    paidAt,
    awaitingPayment: !paidAt && !cancelled,
    dispatched,
    shippedAt,
    deliveredAt,
    invoiced: list.some((s) => s.invoice),
    trackingKnown: shipments !== null,
    tracking,
    // The plugin is read-only: refunds and cancellations go through the store team.
    agentCanChangeOrder: false,
  };
}

/** The order as the agent needs it to answer status, payment, shipping and invoice questions. */
function enrichOrder(order, { names = {}, methodNames = {}, history = [], shipments = [], now = Date.now() } = {}) {
  const status = statusOf(order, names);
  const summary = supportSummary(order, status, shipments, now);
  return {
    number: order.pedidoId,
    status,
    createdAt: validDate(order.data),
    updatedAt: validDate(order.dataUltimaAtualizacao),
    estimatedDelivery: validDate(order.dataEstimadaEntrega),
    customer: { name: text(order.usuario?.nome), email: text(order.usuario?.email) },
    coupon: text(order.cupomDesconto),
    totals: {
      currency: "BRL",
      subtotal: money(order.valorSubTotalSemDescontos),
      discount: money(order.valorDesconto),
      shipping: money(order.valorFrete),
      total: money(order.valorTotalPedido),
    },
    payments: payments(order, methodNames, { awaitingPayment: summary.awaitingPayment }),
    lineItems: lineItems(order),
    shipping: shippingMethod(order),
    deliveryAddress: deliveryAddress(order),
    shipments: shipments || [],
    // Only notes the store marked public; internal notes stay with the team.
    publicNotes: (order.observacao || [])
      .filter((o) => o.publica === true && text(o.observacao))
      .map((o) => ({ note: text(o.observacao), at: validDate(o.data) })),
    statusHistory: history,
    supportSummary: summary,
  };
}

/** One row of an order list. */
function summarizeOrder(order, names) {
  const status = statusOf(order, names);
  return {
    number: order.pedidoId,
    status: status.name,
    statusId: status.id,
    createdAt: validDate(order.data),
    total: money(order.valorTotalPedido),
    currency: "BRL",
    items: (order.itens || []).length,
  };
}

module.exports = {
  orderIdFrom,
  getOrder,
  orderContacts,
  orderDocuments,
  documentKey,
  assertOrderAccess,
  resolveOrderFor,
  statusNames,
  paymentMethodNames,
  getStatusHistory,
  getShipments,
  enrichOrder,
  summarizeOrder,
  validDate,
};
