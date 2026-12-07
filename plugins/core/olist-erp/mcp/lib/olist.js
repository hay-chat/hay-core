/**
 * Olist ERP domain helpers: status tables, identity fields, lookups that turn
 * what a customer says (an order number, a marketplace order id, an email, a
 * CPF) into ERP records, and the compact shapes the tools return.
 *
 * Field names and enums come from the v3 OpenAPI spec
 * (https://erp.olist.com/public-api/v3/swagger/swagger-mintlify.json):
 * ObterPedidoModelResponse, ListagemPedidoModelResponse,
 * ObterNotaFiscalModelResponse, ListagemContatoModelResponse,
 * ListagemProdutosResponseModel, ObterEstoqueProdutoModelResponse.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { staleTracking } = require("@hay/plugin-sdk/stale-tracking");
const { olistApi, olistGetOrNull, OlistApiError } = require("./client");
const { compact } = require("./format");

/** Lists are capped so a reply stays readable. */
const MAX_ORDERS = 10;
const MAX_CONTACTS = 3;

/** Order `situacao` (spec enum) → the ERP's label and a stage the agent can reason with. */
const ORDER_STATUS = {
  8: { label: "Dados incompletos", stage: "incomplete" },
  0: { label: "Aberta", stage: "open" },
  3: { label: "Aprovada", stage: "approved" },
  4: { label: "Preparando envio", stage: "preparing_shipment" },
  1: { label: "Faturada", stage: "invoiced" },
  7: { label: "Pronto para envio", stage: "ready_to_ship" },
  5: { label: "Enviada", stage: "shipped" },
  6: { label: "Entregue", stage: "delivered" },
  10: { label: "Em devolução", stage: "returning" },
  2: { label: "Cancelada", stage: "cancelled" },
  9: { label: "Não entregue", stage: "not_delivered" },
};

/** Invoice (nota fiscal) `situacao` (spec enum, sent as a string). */
const INVOICE_STATUS = {
  1: { label: "Pendente", stage: "pending" },
  2: { label: "Emitida", stage: "issued" },
  3: { label: "Cancelada", stage: "cancelled" },
  4: { label: "Enviada, aguardando recibo", stage: "awaiting_sefaz" },
  5: { label: "Rejeitada", stage: "rejected" },
  6: { label: "Autorizada", stage: "authorized" },
  7: { label: "Emitida DANFE", stage: "authorized" },
  8: { label: "Registrada", stage: "registered" },
  9: { label: "Enviada, aguardando protocolo", stage: "awaiting_sefaz" },
  10: { label: "Denegada", stage: "denied" },
};

const orderStatus = (code) =>
  ORDER_STATUS[Number(code)] || { label: `Situação ${code}`, stage: "unknown" };
const invoiceStatus = (code) =>
  INVOICE_STATUS[Number(code)] || { label: `Situação ${code}`, stage: "unknown" };

const digits = (value) => String(value ?? "").replace(/\D/g, "");

/** A CPF (11 digits) or CNPJ (14 digits), however it was typed. */
function cleanDocument(value) {
  const d = digits(value);
  if (d.length !== 11 && d.length !== 14) {
    throw toolError(
      "BAD_INPUT",
      "That does not look like a CPF (11 digits) or CNPJ (14 digits). Ask the customer to check it.",
    );
  }
  return d;
}

/** "123.456.789-09" → "***.***.789-09": enough to confirm, not to reuse. */
function maskDocument(value) {
  const d = digits(value);
  if (d.length === 11) return `***.***.${d.slice(6, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `**.***.***/${d.slice(8, 12)}-${d.slice(12)}`;
  return null;
}

/** Emails and phones on an ERP contact (order customer, invoice customer, contact). */
function contactsOf(person) {
  const p = person || {};
  return { emails: [p.email, p.emailNfe], phones: [p.celular, p.telefone] };
}

/** `itens` of a v3 list response; a 404 on a list means "nothing matched". */
async function olistList(path, query) {
  try {
    const body = await olistApi("GET", path, { query });
    return Array.isArray(body?.itens) ? body.itens : [];
  } catch (err) {
    if (err instanceof OlistApiError && err.notFound) return [];
    throw err;
  }
}

/** Order numbers are integers in the ERP; e-commerce and marketplace ids are strings. */
function parseOrderReference(value) {
  const ref = String(value ?? "")
    .trim()
    .replace(/^(pedido|order|n[ºo°.]?)\s*/i, "")
    .replace(/^#\s*/, "")
    .trim();
  if (!ref) {
    throw toolError(
      "BAD_INPUT",
      "Give the order number, the store/marketplace order number, or the order id.",
    );
  }
  return ref;
}

const orderNotFound = (ref) =>
  toolError(
    "NOT_FOUND",
    `No Olist ERP order matches "${ref}". Ask the customer to check the number on their ` +
      "confirmation email (the store or marketplace order number also works). With their CPF/CNPJ " +
      "or email, olisterp_find_customer_orders can list their orders instead.",
  );

/**
 * Find an order from what the customer gave: the internal id, the ERP order
 * number, or the e-commerce/marketplace order number. Returns the full order.
 * Several orders can share an e-commerce number (different channels): those
 * come back as candidates instead of a guess.
 */
async function resolveOrder({ order_id, reference }) {
  if (order_id !== undefined && order_id !== null && String(order_id).trim()) {
    const id = digits(order_id);
    const order = id ? await olistGetOrNull(`/pedidos/${id}`) : null;
    if (!order) throw orderNotFound(String(order_id).trim());
    return order;
  }

  const ref = parseOrderReference(reference);
  // ERP order numbers are short integers; anything else is an e-commerce id.
  const searches = /^\d{1,9}$/.test(ref)
    ? [{ numero: ref }, { numeroPedidoEcommerce: ref }]
    : [{ numeroPedidoEcommerce: ref }];

  for (const query of searches) {
    const found = await olistList("/pedidos", { ...query, limit: 5 });
    if (found.length > 1) {
      throw toolError(
        "BAD_INPUT",
        `More than one order matches "${ref}". Ask the customer which one they mean ` +
          "(channel and date), then call again with order_id.",
        {
          details: {
            matches: found.map((o) =>
              compact({
                order_id: o.id,
                number: o.numeroPedido,
                channel: o.ecommerce?.nome || o.ecommerce?.canalVenda,
                createdAt: o.dataCriacao,
              }),
            ),
          },
        },
      );
    }
    if (found.length === 1) {
      const order = await olistGetOrNull(`/pedidos/${found[0].id}`);
      if (order) return order;
    }
  }
  throw orderNotFound(ref);
}

/**
 * Stale flag while the parcel is with the carrier. The API has no carrier
 * events, so "last update" is the ship date.
 * TODO(verify): the date format of `dataEnvio` against a live account; ISO
 * ("2024-01-01" or "2024-01-01 10:00:00") is what the spec's examples show.
 */
function staleOf(order, stage, now) {
  if (stage !== "shipped" || !order.dataEnvio) return null;
  const shippedAt = String(order.dataEnvio).replace(" ", "T");
  if (Number.isNaN(Date.parse(shippedAt))) return null;
  const stale = staleTracking({
    shippedAt,
    destinationCountry: order.enderecoEntrega?.pais,
    now,
  });
  return {
    isStale: stale.isStale,
    daysSinceLastUpdate: stale.daysSinceLastUpdate,
    thresholdDays: stale.thresholdDays,
    staleReason: stale.staleReason,
  };
}

const money = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

const firstName = (name) =>
  typeof name === "string" && name.trim() ? name.trim().split(/\s+/)[0] : null;

/** One order row for a list: enough to say which order is which. */
function shapeOrderRow(order) {
  const status = orderStatus(order.situacao);
  return compact({
    order_id: order.id,
    number: order.numeroPedido,
    status: status.label,
    stage: status.stage,
    createdAt: order.dataCriacao,
    expectedAt: order.dataPrevista,
    totalBRL: money(order.valor),
    channel: order.ecommerce?.nome || order.ecommerce?.canalVenda,
    ecommerceOrderNumber: order.ecommerce?.numeroPedidoEcommerce,
    marketplaceOrderNumber: order.ecommerce?.numeroPedidoCanalVenda,
    carrier: order.transportador?.nome,
    trackingCode: order.transportador?.codigoRastreamento,
    trackingUrl: order.transportador?.urlRastreamento,
  });
}

/** The invoice fields a customer asks about. `link` only once authorized. */
function shapeInvoice(invoice, link) {
  if (!invoice) return null;
  const status = invoiceStatus(invoice.situacao);
  return compact({
    invoice_id: invoice.id,
    number: invoice.numero,
    series: invoice.serie,
    status: status.label,
    stage: status.stage,
    accessKey: invoice.chaveAcesso,
    issuedAt: [invoice.dataEmissao, invoice.horaEmissao].filter(Boolean).join(" ") || null,
    totalBRL: money(invoice.valor),
    link,
  });
}

/**
 * Full order → what a support reply needs. The delivery address is cut to
 * city/state: enough to confirm "is this yours?" without reading it back.
 */
function shapeOrder(order, { invoice = null, invoiceLink = null, now = Date.now() } = {}) {
  const status = orderStatus(order.situacao);
  const t = order.transportador || {};
  const trackingCode = t.codigoRastreamento || invoice?.codigoRastreamento || null;
  const trackingUrl = t.urlRastreamento || invoice?.urlRastreamento || null;
  const nf = order.notaFiscal && order.notaFiscal.id ? order.notaFiscal : null;

  const shaped = compact({
    order_id: order.id,
    number: order.numeroPedido,
    status: status.label,
    stage: status.stage,
    createdAt: order.data,
    expectedAt: order.dataPrevista,
    shippedAt: order.dataEnvio,
    deliveredAt: order.dataEntrega,
    dispatchDeadline: order.dataLimiteDespacho,
    channel: order.ecommerce?.nome || order.ecommerce?.canalVenda,
    ecommerceOrderNumber: order.ecommerce?.numeroPedidoEcommerce,
    marketplaceOrderNumber: order.ecommerce?.numeroPedidoCanalVenda,
    customerFirstName: firstName(order.cliente?.nome),
    deliverTo: compact({
      city: order.enderecoEntrega?.municipio || order.cliente?.endereco?.municipio,
      state: order.enderecoEntrega?.uf || order.cliente?.endereco?.uf,
    }),
    items: (order.itens || []).slice(0, 30).map((item) =>
      compact({
        sku: item.produto?.sku,
        description: item.produto?.descricao,
        quantity: item.quantidade,
        unitPriceBRL: money(item.valorUnitario),
      }),
    ),
    totals: compact({
      productsBRL: money(order.valorTotalProdutos),
      shippingBRL: money(order.valorFrete),
      discountBRL: money(order.valorDesconto),
      orderBRL: money(order.valorTotalPedido),
    }),
    payment: compact({
      method: order.pagamento?.formaRecebimento?.nome,
      means: order.pagamento?.meioPagamento?.nome,
      terms: order.pagamento?.condicaoPagamento,
      installments: Array.isArray(order.pagamento?.parcelas)
        ? order.pagamento.parcelas.length
        : null,
    }),
    shipping: compact({
      carrier: t.nome,
      method: t.formaEnvio?.nome,
      trackingCode,
      trackingUrl,
    }),
    invoice: shapeInvoice(
      nf ? { ...nf, ...(invoice || {}), situacao: (invoice || nf).situacao } : invoice,
      invoiceLink,
    ),
    customerNote: order.observacoes,
    markers: (order.marcadores || []).map((m) => m?.descricao).filter(Boolean),
  });

  const stale = staleOf(order, status.stage, now);
  shaped.supportSummary = compact({
    stage: status.stage,
    isCancelled: status.stage === "cancelled",
    isDelivered: status.stage === "delivered",
    isInvoiced: Boolean(shaped.invoice) && shaped.invoice.stage === "authorized",
    hasTracking: Boolean(trackingCode || trackingUrl),
    tracking: stale,
  });
  shaped.summary = summarizeOrder(shaped);
  return shaped;
}

function summarizeOrder(o) {
  const parts = [`Order ${o.number ?? o.order_id}: ${o.status}`];
  if (o.channel) parts[0] += ` (${o.channel})`;
  if (o.shipping?.carrier) parts.push(`carrier ${o.shipping.carrier}`);
  if (o.shipping?.trackingCode) parts.push(`tracking ${o.shipping.trackingCode}`);
  if (o.shippedAt) parts.push(`shipped ${o.shippedAt}`);
  if (o.deliveredAt) parts.push(`delivered ${o.deliveredAt}`);
  else if (o.expectedAt) parts.push(`expected ${o.expectedAt}`);
  if (o.invoice) parts.push(`invoice ${o.invoice.number ?? ""} ${o.invoice.status}`.trim());
  if (o.supportSummary?.tracking?.isStale) {
    parts.push(
      `no delivery ${o.supportSummary.tracking.daysSinceLastUpdate} days after shipping: ` +
        "it looks stuck",
    );
  }
  return `${parts.join(", ")}.`;
}

/** Invoices are only linked once SEFAZ authorized them; a failed link fetch is not fatal. */
async function invoiceLinkOf(invoiceId, situacao) {
  if (!invoiceId || invoiceStatus(situacao).stage !== "authorized") return null;
  try {
    const body = await olistApi("GET", `/notas/${invoiceId}/link`);
    return typeof body?.link === "string" && body.link ? body.link : null;
  } catch (err) {
    console.error("[olist-erp] invoice link unavailable", { status: err?.status });
    return null;
  }
}

/**
 * Contacts matching an email, mobile phone or CPF/CNPJ (whichever is given, in
 * that order of precision: document, email, phone).
 * TODO(verify): whether `cpfCnpj` and `celular` searches need the digits only or
 * the formatted value the ERP stores; digits are sent.
 */
async function findContacts({ document, email, phone }) {
  let query;
  if (document) query = { cpfCnpj: cleanDocument(document) };
  else if (email) query = { email: String(email).trim() };
  else if (phone) query = { celular: digits(phone) };
  else return [];
  const found = await olistList("/contatos", { ...query, limit: 10 });
  // "E" = deleted.
  return found.filter((c) => c.situacao !== "E");
}

/** Orders of the given contacts, newest first. */
async function ordersOfContacts(contacts) {
  const ids = new Set(contacts.map((c) => c.id).filter((id) => id !== undefined));
  const queries = contacts.slice(0, MAX_CONTACTS).map((c) => {
    const doc = digits(c.cpfCnpj);
    return doc.length === 11 || doc.length === 14
      ? { cpfCnpj: doc }
      : c.codigo
        ? { codigoCliente: c.codigo }
        : { nomeCliente: c.nome };
  });
  const lists = await Promise.all(
    queries.map((q) => olistList("/pedidos", { ...q, orderBy: "desc", limit: 20 })),
  );
  const seen = new Set();
  return lists
    .flat()
    .filter((o) => !seen.has(o.id) && seen.add(o.id))
    .filter((o) => o.cliente?.id === undefined || ids.size === 0 || ids.has(o.cliente.id))
    .sort(byNewest);
}

function byNewest(a, b) {
  const da = String(a.dataCriacao || a.data || "");
  const db = String(b.dataCriacao || b.data || "");
  if (da !== db) return db.localeCompare(da);
  return (Number(b.id) || 0) - (Number(a.id) || 0);
}

module.exports = {
  MAX_ORDERS,
  ORDER_STATUS,
  INVOICE_STATUS,
  orderStatus,
  invoiceStatus,
  digits,
  cleanDocument,
  maskDocument,
  contactsOf,
  olistList,
  parseOrderReference,
  resolveOrder,
  shapeOrderRow,
  shapeOrder,
  shapeInvoice,
  invoiceLinkOf,
  findContacts,
  ordersOfContacts,
  byNewest,
  money,
};
