/**
 * What a support reply needs from Bling's sales order, invoice (NF-e) and
 * logistics object, shaped for the agent: names instead of ids, money with its
 * currency, dates labelled, internal fields (cost, commissions, taxes) left out.
 *
 * Field names and enums are from the Bling API v3 OpenAPI document
 * (https://developer.bling.com.br/referencia):
 *   GET /pedidos/vendas/{id}      PedidoVenda (situacao.id, loja.id, notaFiscal.id,
 *                                 transporte.volumes[].{id, servico, codigoRastreamento})
 *   GET /nfe/{id}                 NotaFiscal (situacao 1-11, numero, serie, chaveAcesso,
 *                                 linkDanfe, linkPDF)
 *   GET /logisticas/objetos/{id}  rastreamento.{codigo, descricao, situacao 0-9, url,
 *                                 ultimaAlteracao}, dataSaida, prazoEntregaPrevisto
 */

const { staleTracking } = require("@hay/plugin-sdk/stale-tracking");
const { blingGetOrNull } = require("./client");
const { compact, str, blingDate, blingDateToIso, money } = require("./format");
const { statusName, salesChannel, data } = require("./lookups");

/** NF-e situations (GET /nfe `situacao`), with what the agent can tell the customer. */
const INVOICE_STATES = {
  1: { state: "pending", description: "The invoice was created but not yet sent to SEFAZ." },
  2: { state: "cancelled", description: "The invoice was cancelled." },
  3: { state: "awaiting_receipt", description: "The invoice was sent and is waiting for SEFAZ's receipt." },
  4: { state: "rejected", description: "SEFAZ rejected the invoice; the store has to correct and resend it." },
  5: { state: "authorized", description: "The invoice is authorized by SEFAZ." },
  6: { state: "danfe_issued", description: "The invoice is authorized and its DANFE was printed." },
  7: { state: "registered", description: "The invoice is registered." },
  8: { state: "awaiting_protocol", description: "The invoice is waiting for SEFAZ's authorization protocol." },
  9: { state: "denied", description: "SEFAZ denied the invoice." },
  10: { state: "checking_status", description: "Bling is checking the invoice's status with SEFAZ." },
  11: { state: "blocked", description: "The invoice is blocked." },
};
/** Situations in which the DANFE/XML is a valid document the customer can use. */
const AUTHORIZED_INVOICE = new Set([5, 6, 7]);

/** Logistics object tracking situations (rastreamento.situacao). */
const TRACKING_STATES = {
  0: { stage: "posted", description: "The parcel was posted with the carrier." },
  1: { stage: "in_transit", description: "The parcel is on its way." },
  2: { stage: "not_delivered", description: "The carrier could not deliver the parcel." },
  3: { stage: "delivered", description: "The parcel was delivered." },
  4: { stage: "awaiting_pickup", description: "The parcel is waiting to be picked up by the customer." },
  5: { stage: "label_bought", description: "The shipping label was bought; the parcel has not been posted yet." },
  6: { stage: "linked", description: "A shipment was linked to the order; it has not been posted yet." },
  7: { stage: "delayed", description: "The carrier reports the delivery as late." },
  8: { stage: "not_posted", description: "The parcel has not been posted yet." },
  9: { stage: "suspended", description: "Delivery was suspended." },
};
const SHIPPED_STAGES = new Set(["posted", "in_transit", "not_delivered", "delivered", "awaiting_pickup", "delayed", "suspended"]);

/** The fields that tell one order from another in a list. */
async function summarizeOrder(order) {
  const [status, channel] = await Promise.all([
    statusName(order.situacao?.id),
    salesChannel(order.loja?.id),
  ]);
  return compact({
    order_id: order.id,
    number: order.numero,
    storeOrderNumber: str(order.numeroLoja),
    date: blingDate(order.data),
    total: order.total,
    currency: "BRL",
    status,
    channel: channel.name,
  });
}

function shapeInvoice(nfe) {
  if (!nfe) return null;
  const known = INVOICE_STATES[nfe.situacao];
  const authorized = AUTHORIZED_INVOICE.has(nfe.situacao);
  return compact({
    invoice_id: nfe.id,
    number: str(nfe.numero),
    series: nfe.serie,
    state: known?.state || "unknown",
    stateDescription: known?.description,
    issuedAt: blingDate(nfe.dataEmissao),
    accessKey: str(nfe.chaveAcesso),
    total: nfe.valorNota,
    // Links to an unauthorized invoice would hand out a document that is not valid.
    danfeUrl: authorized ? str(nfe.linkDanfe) : null,
    pdfUrl: authorized ? str(nfe.linkPDF) : null,
    storeOrderNumber: str(nfe.numeroPedidoLoja),
  });
}

async function getInvoice(id) {
  if (!id) return null;
  return data(await blingGetOrNull(`/nfe/${id}`)) || null;
}

function shippingAddress(etiqueta) {
  if (!etiqueta) return null;
  const line = [etiqueta.endereco, etiqueta.numero].map(str).filter(Boolean).join(", ");
  const address = compact({
    name: str(etiqueta.nome),
    street: line || null,
    complement: str(etiqueta.complemento),
    district: str(etiqueta.bairro),
    city: str(etiqueta.municipio),
    state: str(etiqueta.uf),
    zip: str(etiqueta.cep),
  });
  return Object.keys(address).length ? address : null;
}

function volumes(order) {
  return (order.transporte?.volumes || []).map((v) =>
    compact({ volume_id: v.id, service: str(v.servico), trackingCode: str(v.codigoRastreamento) }),
  );
}

/** The full order for a support reply. */
async function shapeOrder(order, contact) {
  const [summary, invoice] = await Promise.all([
    summarizeOrder(order),
    getInvoice(order.notaFiscal?.id),
  ]);
  const channel = await salesChannel(order.loja?.id);
  const transport = order.transporte || {};
  const shapedInvoice = shapeInvoice(invoice);
  const shipments = volumes(order);
  const discount = order.desconto?.valor
    ? order.desconto.unidade === "PERCENTUAL"
      ? `${order.desconto.valor}%`
      : order.desconto.valor
    : null;

  const parts = [
    `Order ${order.numero}` + (summary.storeOrderNumber ? ` (store order ${summary.storeOrderNumber})` : ""),
    `from ${channel.name}`,
    summary.date ? `placed ${summary.date}` : null,
    `status: ${summary.status || "unknown"}`,
    `total ${money(order.total)}`,
    shapedInvoice
      ? `invoice (NF-e) ${shapedInvoice.number || ""} ${shapedInvoice.state}`.replace(/\s+/g, " ")
      : "no invoice yet",
    shipments.some((s) => s.trackingCode)
      ? `tracking ${shipments.map((s) => s.trackingCode).filter(Boolean).join(", ")}`
      : "no tracking code yet",
  ].filter(Boolean);

  return compact({
    ...summary,
    channelType: channel.type,
    marketplaceBuyer: str(order.intermediador?.nomeUsuario),
    customer: contact
      ? compact({ name: str(contact.nome), email: str(contact.email) })
      : compact({ name: str(order.contato?.nome) }),
    expectedDate: blingDate(order.dataPrevista),
    shippedDate: blingDate(order.dataSaida),
    items: (order.itens || []).map((item) =>
      compact({
        sku: str(item.codigo),
        description: str(item.descricao),
        quantity: item.quantidade,
        unitPrice: item.valor,
      }),
    ),
    totals: compact({
      products: order.totalProdutos,
      shipping: transport.frete,
      discount,
      otherCharges: order.outrasDespesas || null,
      total: order.total,
      currency: "BRL",
    }),
    installments: (order.parcelas || []).map((p) =>
      compact({ dueDate: blingDate(p.dataVencimento), amount: p.valor }),
    ),
    shipping: compact({
      carrier: str(transport.contato?.nome),
      deliveryDays: transport.prazoEntrega || null,
      address: shippingAddress(transport.etiqueta),
      shipments,
    }),
    invoice: shapedInvoice,
    customerNotes: str(order.observacoes),
    summary: parts.join("; ") + ".",
    next:
      shipments.length > 0
        ? "For where the parcel is now, call bling_track_order."
        : "Nothing has been dispatched yet in Bling.",
  });
}

/** Tracking of one volume: the logistics object when Bling has one, else what the order says. */
async function trackVolume(volume, order) {
  // TODO(verify): the docs do not say that an order volume's id is the
  // logistics object id; a 404 falls back to the order's own service and code.
  const object = volume.volume_id
    ? data(await blingGetOrNull(`/logisticas/objetos/${volume.volume_id}`))
    : null;
  const tracking = object?.rastreamento || {};
  const known = TRACKING_STATES[tracking.situacao];
  const trackingCode = str(tracking.codigo) || volume.trackingCode || null;
  const shippedAt = blingDateToIso(object?.dataSaida) || blingDateToIso(order.dataSaida);
  const lastEventAt = blingDateToIso(tracking.ultimaAlteracao);
  const delivered = known?.stage === "delivered";
  const shipped = known ? SHIPPED_STAGES.has(known.stage) : Boolean(trackingCode && shippedAt);

  return compact({
    service: volume.service,
    trackingCode,
    stage: known?.stage || (trackingCode ? "unknown" : "not_shipped"),
    stageDescription:
      known?.description ||
      (trackingCode
        ? "Bling has a tracking code but no tracking status; share the code or carrier link."
        : "No tracking code yet: the parcel has not been dispatched."),
    carrierStatus: str(tracking.descricao),
    trackingUrl: str(tracking.url),
    origin: str(tracking.origem),
    destination: str(tracking.destino),
    lastUpdate: blingDate(tracking.ultimaAlteracao),
    shippedDate: blingDate(object?.dataSaida) || blingDate(order.dataSaida),
    expectedDeliveryDays: object?.prazoEntregaPrevisto || null,
    tracking: shipped
      ? staleTracking({
          shippedAt,
          lastEventAt,
          deliveredAt: delivered ? lastEventAt || shippedAt : null,
        })
      : null,
  });
}

module.exports = {
  INVOICE_STATES,
  TRACKING_STATES,
  summarizeOrder,
  shapeOrder,
  shapeInvoice,
  getInvoice,
  volumes,
  trackVolume,
};
