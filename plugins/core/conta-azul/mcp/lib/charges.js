/**
 * Receivables (contas a receber / parcelas) and their charges (cobranças: boleto,
 * Pix, payment link), shaped for a conversation.
 *
 * Endpoints (OpenAPI "Financeiro", https://developers.contaazul.com/open-api-docs/open-api-finance):
 *   GET /v1/financeiro/contas-a-receber   needs one full date range (≤ 365 days); filters
 *                                         ids_clientes, status (EM_ABERTO, ATRASADO, RECEBIDO,
 *                                         RECEBIDO_PARCIAL, RENEGOCIADO, PERDIDO; English accepted)
 *                                         → { itens: [{ id, descricao, data_vencimento, total, pago,
 *                                         nao_pago, status, status_traduzido, cliente { id, nome } }] }
 *   GET /v1/financeiro/parcelas/{id}      one installment, with solicitacoes_cobrancas
 *                                         [{ id, url, tipo_solicitacao_cobranca, status_solicitacao_cobranca,
 *                                         data_vencimento }]
 *   GET /v1/financeiro/parcelas?id_evento= the installments of a financial event (a sale's)
 */

const { caGetOrNull } = require("./client");
const { compact, str, num, day, money, todaySaoPaulo } = require("./format");

/** Installment / receivable status, from the Portuguese or English values the API returns. */
const STATUS = {
  PENDENTE: "open",
  EM_ABERTO: "open",
  PENDING: "open",
  ATRASADO: "overdue",
  OVERDUE: "overdue",
  QUITADO: "paid",
  RECEBIDO: "paid",
  ACQUITTED: "paid",
  RECEBIDO_PARCIAL: "partially_paid",
  PARTIAL: "partially_paid",
  RENEGOCIADO: "renegotiated",
  RENEGOTIATED: "renegotiated",
  PERDIDO: "lost",
  LOST: "lost",
  CANCELADO: "cancelled",
  CANCELED: "cancelled",
  CANCELLED: "cancelled",
};

/** Statuses that still expect a payment. */
const UNPAID = new Set(["open", "overdue", "partially_paid"]);

const CHARGE_TYPE = {
  BOLETO: "boleto",
  BOLETO_REGISTRADO: "boleto",
  PIX_COBRANCA: "pix",
  LINK_PAGAMENTO: "payment_link",
};

/** Charge statuses whose link still works for paying. */
const PAYABLE_CHARGE = new Set(["REGISTRADO", "AGUARDANDO_CONFIRMACAO", "REMESSA_GERADO", "REMESSA_PENDENTE"]);

function normalizeStatus(raw, dueDate, today = todaySaoPaulo()) {
  const status = STATUS[String(raw || "").trim().toUpperCase()] || null;
  // An open installment past its due date is overdue even when the API still says pending.
  if (status === "open" && dueDate && dueDate < today) return "overdue";
  return status;
}

/**
 * The charge (boleto / Pix / link) a customer can still pay for this installment:
 * the most recent payable one, preferring the installment's latest charge.
 */
function payableCharge(parcela) {
  const charges = (Array.isArray(parcela?.solicitacoes_cobrancas) ? parcela.solicitacoes_cobrancas : []).filter(
    (c) => str(c?.url) && PAYABLE_CHARGE.has(String(c.status_solicitacao_cobranca || "").toUpperCase()),
  );
  if (!charges.length) return null;
  const latestId = parcela.id_ultimo_solicitacao_cobranca;
  const chosen =
    charges.find((c) => latestId && c.id === latestId) ||
    [...charges].sort((a, b) => String(b.data_vencimento || "").localeCompare(String(a.data_vencimento || "")))[0];
  return compact({
    type: CHARGE_TYPE[String(chosen.tipo_solicitacao_cobranca || "").toUpperCase()] || "other",
    url: str(chosen.url),
    dueDate: day(chosen.data_vencimento),
    status: String(chosen.status_solicitacao_cobranca).toLowerCase(),
  });
}

/** An installment (parcela) for the agent: amounts, status and the payment link when one is open. */
function shapeInstallment(parcela, today = todaySaoPaulo()) {
  const dueDate = day(parcela.data_vencimento);
  const status = normalizeStatus(parcela.status, dueDate, today);
  const total = num(parcela.valor_composicao?.valor_liquido) ?? num(parcela.valor_total_liquido);
  return compact({
    installment_id: parcela.id,
    number: num(parcela.indice),
    description: str(parcela.descricao),
    dueDate,
    total,
    paid: num(parcela.valor_pago),
    unpaid: num(parcela.nao_pago),
    currency: "BRL",
    status,
    paymentMethod: str(parcela.metodo_pagamento)?.toLowerCase(),
    payment: UNPAID.has(status) ? payableCharge(parcela) : null,
  });
}

/** A receivable list item (contas a receber) for the agent. */
function shapeReceivable(item, today = todaySaoPaulo()) {
  const dueDate = day(item.data_vencimento);
  return compact({
    installment_id: item.id,
    description: str(item.descricao),
    dueDate,
    total: num(item.total),
    paid: num(item.pago),
    unpaid: num(item.nao_pago),
    currency: "BRL",
    status: normalizeStatus(item.status, dueDate, today) || str(item.status_traduzido),
  });
}

/** The installment with its charges (null when Conta Azul does not know it). */
async function getInstallment(id) {
  return (await caGetOrNull(`/v1/financeiro/parcelas/${encodeURIComponent(id)}`)) || null;
}

/** The installments of a financial event (a sale's receivable), oldest due first. */
async function installmentsOfEvent(eventId) {
  if (!eventId) return [];
  const body = await caGetOrNull("/v1/financeiro/parcelas", { id_evento: eventId });
  const list = Array.isArray(body) ? body : Array.isArray(body?.itens) ? body.itens : [];
  return [...list].sort((a, b) => String(a.data_vencimento || "").localeCompare(String(b.data_vencimento || "")));
}

/** One line per installment for a summary. */
function installmentLine(i) {
  const amount = money(UNPAID.has(i.status) && i.unpaid !== undefined ? i.unpaid : i.total) || "no amount";
  const link = i.payment?.url ? `, ${i.payment.type} link available` : "";
  return `${i.description || "Installment"} due ${i.dueDate || "?"}: ${amount}, ${String(i.status || "unknown").replace("_", " ")}${link}`;
}

module.exports = {
  STATUS,
  UNPAID,
  normalizeStatus,
  payableCharge,
  shapeInstallment,
  shapeReceivable,
  getInstallment,
  installmentsOfEvent,
  installmentLine,
};
