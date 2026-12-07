/**
 * Omie domain helpers: turn what a customer says (a CPF/CNPJ, an email, an
 * order or invoice number) into Omie records, check they belong to the caller,
 * and shape them for a conversation.
 *
 * Field names come from each service's documentation page:
 *   geral/clientes        https://app.omie.com.br/api/v1/geral/clientes/
 *   produtos/pedido       https://app.omie.com.br/api/v1/produtos/pedido/
 *   produtos/etapafat     https://app.omie.com.br/api/v1/produtos/etapafat/
 *   produtos/nfconsultar  https://app.omie.com.br/api/v1/produtos/nfconsultar/
 *   produtos/dfedocs      https://app.omie.com.br/api/v1/produtos/dfedocs/
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  NOT_VERIFIED,
  sameEmail,
  samePhone,
} = require("@hay/plugin-sdk/identity");
const { omieCall, omieCallOrNull } = require("./client");
const { compact } = require("./format");

const MAX_ORDERS = 10;
const MAX_CUSTOMERS = 3;
/** Pages of 100 customers scanned when looking a customer up by email or phone. */
const CONTACT_SCAN_PAGES = 3;
const CLIENT_CACHE_MS = 5 * 60_000;

const digits = (value) => String(value ?? "").replace(/\D/g, "");
const yes = (value) => String(value ?? "").toUpperCase() === "S";

/** A CPF (11 digits) or CNPJ (14 digits), however it was typed; digits only. */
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

/** Omie stores documents with their mask: 123.456.789-09 / 12.345.678/0001-90. */
function formatDocument(d) {
  if (d.length === 11) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
}

/** "123.456.789-09" → "***.***.789-09": enough to confirm, not to reuse. */
function maskDocument(value) {
  const d = digits(value);
  if (d.length === 11) return `***.***.${d.slice(6, 9)}-${d.slice(9)}`;
  if (d.length === 14) return `**.***.***/${d.slice(8, 12)}-${d.slice(12)}`;
  return null;
}

/** "dd/mm/aaaa" for today in Brazil (Omie's date format). */
function todayBr(now = new Date()) {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(now);
}

const phoneOf = (ddd, number) => {
  const d = `${digits(ddd)}${digits(number)}`;
  return d.length >= 8 ? d : null;
};

/** Emails and phones on an Omie customer record. The email field may hold several. */
function contactsOf(client) {
  const c = client || {};
  const emails = String(c.email || "")
    .split(/[;,\s]+/)
    .map((e) => e.trim())
    .filter((e) => e.includes("@"));
  const phones = [
    phoneOf(c.telefone1_ddd, c.telefone1_numero),
    phoneOf(c.telefone2_ddd, c.telefone2_numero),
  ].filter(Boolean);
  return { emails, phones };
}

const isActive = (client) => !yes(client?.inativo);

/** Customer records seen in lists, so ConsultarCliente is not asked twice in a minute. */
const clientCache = new Map();

function remember(clients) {
  const at = Date.now();
  for (const c of clients) {
    if (c && c.codigo_cliente_omie) clientCache.set(String(c.codigo_cliente_omie), { at, c });
  }
  return clients;
}

function resetDomainState() {
  clientCache.clear();
  stagesPromise = null;
}

async function listClients(param) {
  const res = await omieCallOrNull("geral/clientes", "ListarClientes", {
    pagina: 1,
    registros_por_pagina: 50,
    apenas_importado_api: "N",
    ...param,
  });
  return { clients: remember(res?.clientes_cadastro || []), pages: res?.total_de_paginas || 0 };
}

async function findClientsByDocument(document) {
  const { clients } = await listClients({ clientesFiltro: { cnpj_cpf: formatDocument(document) } });
  // Omie may match partially; keep only the exact document.
  return clients.filter((c) => digits(c.cnpj_cpf) === document && isActive(c));
}

/**
 * Omie's customer list cannot filter by email or phone (only by CPF/CNPJ, name,
 * code or tag), so scan the most recently created customers, newest first.
 */
async function findClientsByContact({ email, phone }) {
  const found = [];
  for (let page = 1; page <= CONTACT_SCAN_PAGES; page++) {
    const { clients, pages } = await listClients({
      pagina: page,
      registros_por_pagina: 100,
      ordem_decrescente: "S",
    });
    for (const c of clients) {
      if (!isActive(c)) continue;
      const on = contactsOf(c);
      if (
        (email && on.emails.some((e) => sameEmail(e, email))) ||
        (phone && on.phones.some((p) => samePhone(p, phone)))
      ) {
        found.push(c);
      }
    }
    if (found.length || page >= pages) break;
  }
  return found;
}

/** One customer by Omie id (from a list seen in the last minutes, or ConsultarCliente). */
async function getClient(id) {
  const hit = clientCache.get(String(id));
  if (hit && Date.now() - hit.at < CLIENT_CACHE_MS) return hit.c;
  const client = await omieCallOrNull("geral/clientes", "ConsultarCliente", {
    codigo_cliente_omie: Number(id),
  });
  if (client) remember([client]);
  return client;
}

/**
 * The verified customer's Omie records (staff: whoever was asked for), by
 * CPF/CNPJ, email or phone. A document search is filtered by ownership too.
 */
async function resolveCustomers({ document, email, phone }, extra) {
  const identity = callerIdentity(extra);
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);

  let found;
  if (document && document.trim()) {
    found = await findClientsByDocument(cleanDocument(document));
  } else {
    const asked = lookupFor(identity, {
      email: email?.trim() || undefined,
      phone: phone?.trim() || undefined,
    });
    if (!asked.email && !asked.phone) {
      throw toolError("BAD_INPUT", "Ask the customer for their CPF/CNPJ or email.");
    }
    found = await findClientsByContact(asked);
  }

  const owned = found.filter((c) => ownsRecord(identity, contactsOf(c)));
  if (!owned.length) {
    throw toolError(
      "NOT_FOUND",
      "No Omie customer was found for this customer. Ask for the CPF or CNPJ used on their " +
        "purchases: it is the most reliable way to find them in Omie.",
    );
  }
  return { identity, clients: owned.slice(0, MAX_CUSTOMERS) };
}

/** One customer record for a tool that needs exactly one, or candidates to ask about. */
function singleClient(clients, customerId) {
  if (customerId) {
    const pick = clients.find((c) => String(c.codigo_cliente_omie) === String(customerId).trim());
    if (!pick) {
      throw toolError(
        "PRECONDITION",
        "That customer_id is not one of this customer's records. Use omie_find_customer.",
      );
    }
    return pick;
  }
  if (clients.length > 1) {
    throw toolError(
      "BAD_INPUT",
      "This customer has several records in Omie. Ask which company or name it is, then call " +
        "again with customer_id.",
      { details: { matches: clients.map(shapeClient) } },
    );
  }
  return clients[0];
}

function shapeClient(c) {
  const on = contactsOf(c);
  return compact({
    customer_id: c.codigo_cliente_omie,
    name: c.razao_social,
    tradeName: c.nome_fantasia !== c.razao_social ? c.nome_fantasia : null,
    document: maskDocument(c.cnpj_cpf),
    emails: on.emails,
    phones: [
      c.telefone1_numero ? `(${c.telefone1_ddd || ""}) ${c.telefone1_numero}` : null,
      c.telefone2_numero ? `(${c.telefone2_ddd || ""}) ${c.telefone2_numero}` : null,
    ].filter(Boolean),
    address: compact({
      street: c.endereco,
      number: c.endereco_numero,
      complement: c.complemento,
      neighborhood: c.bairro,
      city: c.cidade,
      state: c.estado,
      postalCode: c.cep,
    }),
  });
}

// ---------------------------------------------------------------- orders

/** Billing stage names, which each company can rename (ListarEtapasFaturamento). */
let stagesPromise = null;
/** cCodOperacao of product sales, as listed under opPedido in produtos/nfconsultar. */
const PRODUCT_SALE_OPERATION = "11";

function stageNames() {
  if (!stagesPromise) {
    stagesPromise = omieCall("produtos/etapafat", "ListarEtapasFaturamento", {
      pagina: 1,
      registros_por_pagina: 50,
    })
      .then((res) => {
        const ops = res?.cadastros || [];
        const op = ops.find((o) => String(o.cCodOperacao) === PRODUCT_SALE_OPERATION) || ops[0];
        const names = {};
        for (const e of op?.etapas || []) {
          const name = e.cDescricao || e.cDescrPadrao;
          if (e.cCodigo && name) names[String(e.cCodigo)] = name;
        }
        return names;
      })
      .catch((err) => {
        // Stage names are a nicety: answer with the codes, and try again next time.
        console.error("[omie] could not read billing stages:", err?.message || err);
        stagesPromise = null;
        return {};
      });
  }
  return stagesPromise;
}

/** Where an order stands, from its flags first, then its billing stage. */
function orderStatus(order, names = {}) {
  const info = order.infoCadastro || {};
  const head = order.cabecalho || {};
  const etapa = head.etapa ? String(head.etapa) : null;
  const step = etapa ? names[etapa] || `Etapa ${etapa}` : null;
  if (yes(info.cancelado)) return { stage: "cancelled", label: "Cancelado" };
  if (yes(info.devolvido)) return { stage: "returned", label: "Devolvido" };
  if (yes(info.devolvido_parcial)) {
    return { stage: "partially_returned", label: "Devolvido parcialmente" };
  }
  if (yes(info.denegado)) return { stage: "invoice_denied", label: "NF-e denegada", step };
  if (yes(info.faturado)) return { stage: "invoiced", label: "Faturado", step };
  if (yes(head.encerrado)) return { stage: "closed", label: "Encerrado", step };
  return { stage: "open", label: step || "Em aberto", step };
}

const ORDER_ARRAY = "pedido_venda_produto";

/** A customer's orders, newest first. Omie lists oldest first, so read the last page. */
async function ordersOfClient(clientId) {
  const base = {
    registros_por_pagina: 20,
    apenas_importado_api: "N",
    filtrar_por_cliente: Number(clientId),
  };
  const first = await omieCallOrNull("produtos/pedido", "ListarPedidos", { ...base, pagina: 1 });
  if (!first) return [];
  let orders = first[ORDER_ARRAY] || [];
  const pages = Number(first.total_de_paginas) || 1;
  if (pages > 1) {
    const last = await omieCallOrNull("produtos/pedido", "ListarPedidos", {
      ...base,
      pagina: pages,
    });
    orders = last?.[ORDER_ARRAY] || [];
    if (orders.length < MAX_ORDERS && pages > 2) {
      const before = await omieCallOrNull("produtos/pedido", "ListarPedidos", {
        ...base,
        pagina: pages - 1,
      });
      orders = [...(before?.[ORDER_ARRAY] || []), ...orders];
    } else if (orders.length < MAX_ORDERS) {
      orders = [...(first[ORDER_ARRAY] || []), ...orders];
    }
  }
  return (
    orders
      // Omie filtered by customer already; keep another customer's order out whatever it returns.
      .filter((o) => String(o.cabecalho?.codigo_cliente) === String(clientId))
      .sort((a, b) => Number(b.cabecalho?.codigo_pedido || 0) - Number(a.cabecalho?.codigo_pedido || 0))
  );
}

/** "#1042", "pedido 1042", "PV-1042" → "1042". */
function parseOrderNumber(reference) {
  const d = digits(reference);
  if (!d || d.length > 15) {
    throw toolError(
      "BAD_INPUT",
      "Give the order number shown in Omie (digits, e.g. 1042), or the order_id from " +
        "omie_list_customer_orders.",
    );
  }
  return String(Number(d));
}

/** One sales order by its Omie number or its internal id. */
async function findOrder({ reference, order_id }) {
  if (order_id && String(order_id).trim()) {
    const res = await omieCallOrNull("produtos/pedido", "ConsultarPedido", {
      codigo_pedido: Number(digits(order_id)),
    });
    if (res?.[ORDER_ARRAY]) return res[ORDER_ARRAY];
    throw toolError("NOT_FOUND", "No Omie sales order has that order_id.");
  }
  if (!reference || !String(reference).trim()) {
    throw toolError("BAD_INPUT", "Give the order number, or the order_id.");
  }
  const number = parseOrderNumber(reference);
  const res = await omieCallOrNull("produtos/pedido", "ListarPedidos", {
    pagina: 1,
    registros_por_pagina: 5,
    apenas_importado_api: "N",
    numero_pedido_de: Number(number),
    numero_pedido_ate: Number(number),
  });
  const orders = (res?.[ORDER_ARRAY] || []).filter(
    (o) => String(Number(digits(o.cabecalho?.numero_pedido))) === number,
  );
  if (!orders.length) {
    throw toolError(
      "NOT_FOUND",
      `No Omie sales order has number ${number}. Ask the customer to check the number, or ` +
        "list their orders with omie_list_customer_orders.",
    );
  }
  return orders[0];
}

const money = (value) => (value === undefined || value === null ? null : Number(value));

function shapeOrderRow(order, names) {
  const head = order.cabecalho || {};
  const info = order.infoCadastro || {};
  const status = orderStatus(order, names);
  return compact({
    order_id: head.codigo_pedido,
    number: head.numero_pedido,
    status: status.stage,
    statusLabel: status.label,
    step: status.step,
    createdAt: info.dInc,
    invoicedAt: info.dFat,
    cancelledAt: info.dCan,
    total: money(order.total_pedido?.valor_total_pedido),
    currency: "BRL",
    trackingCode: order.frete?.codigo_rastreio,
  });
}

function shapeOrder(order, names) {
  const head = order.cabecalho || {};
  const info = order.infoCadastro || {};
  const frete = order.frete || {};
  const status = orderStatus(order, names);
  const items = (order.det || []).map((d) => d.produto || {});
  const parcelas = order.lista_parcelas?.parcela || [];
  return compact({
    order_id: head.codigo_pedido,
    number: head.numero_pedido,
    customerOrderNumber: order.informacoes_adicionais?.numero_pedido_cliente,
    status: status.stage,
    statusLabel: status.label,
    step: status.step,
    dates: compact({
      createdAt: info.dInc,
      expectedBilling: head.data_previsao,
      invoicedAt: info.dFat,
      cancelledAt: info.dCan,
    }),
    totals: compact({
      goods: money(order.total_pedido?.valor_mercadorias),
      discount: money(order.total_pedido?.valor_descontos) || null,
      shipping: money(frete.valor_frete) || null,
      total: money(order.total_pedido?.valor_total_pedido),
      currency: "BRL",
    }),
    items: items.slice(0, 30).map((p) =>
      compact({
        code: p.codigo,
        description: p.descricao,
        quantity: p.quantidade,
        unitPrice: money(p.valor_unitario),
        total: money(p.valor_total),
      }),
    ),
    moreItems: items.length > 30 ? items.length - 30 : null,
    installments: parcelas.map((p) =>
      compact({
        number: p.numero_parcela,
        amount: money(p.valor),
        dueDate: p.data_vencimento,
        method: p.descr_meio_pagamento,
      }),
    ),
    shipping: compact({
      trackingCode: frete.codigo_rastreio,
      trackingUrl: frete.link_rastreio,
      expectedDelivery: frete.previsao_entrega,
      volumes: frete.quantidade_volumes || null,
    }),
  });
}

// ---------------------------------------------------------------- invoices

/** An outgoing NF-e, by number (and series) or by the sales order it came from. */
async function consultInvoice(param) {
  return omieCallOrNull("produtos/nfconsultar", "ConsultarNF", { tpNF: "1", ...param });
}

function invoiceStatus(nf) {
  const ide = nf.ide || {};
  if (ide.dCan) return { stage: "cancelled", label: "Cancelada" };
  if (yes(ide.cDeneg)) return { stage: "denied", label: "Denegada" };
  if (ide.dInut) return { stage: "voided", label: "Inutilizada" };
  return { stage: "issued", label: "Emitida" };
}

/** DANFE (PDF) and portal links of an issued NF-e (ObterNfe); null when Omie has none. */
async function invoiceDocuments(nf) {
  const id = nf.compl?.nIdNF;
  if (!id || invoiceStatus(nf).stage !== "issued") return null;
  const docs = await omieCallOrNull("produtos/dfedocs", "ObterNfe", { nIdNfe: Number(id) });
  if (!docs || (docs.cCodStatus && String(docs.cCodStatus) !== "0")) return null;
  return compact({ danfeUrl: docs.cPdf, portalUrl: docs.cLinkPortal });
}

module.exports = {
  MAX_ORDERS,
  digits,
  yes,
  cleanDocument,
  formatDocument,
  maskDocument,
  todayBr,
  contactsOf,
  getClient,
  resolveCustomers,
  singleClient,
  shapeClient,
  stageNames,
  orderStatus,
  ordersOfClient,
  findOrder,
  shapeOrderRow,
  shapeOrder,
  consultInvoice,
  invoiceStatus,
  invoiceDocuments,
  money,
  resetDomainState,
};
