/**
 * Receivables and charges tool: "do I owe anything / send me the boleto / was my payment received?".
 *
 *   conta_azul_list_customer_charges   customer → GET /v1/financeiro/contas-a-receber?ids_clientes=
 *                                      → GET /v1/financeiro/parcelas/{id} for the unpaid ones
 *                                        (boleto / Pix / payment link)
 *
 * The receivables search needs a due-date range of at most 365 days
 * (https://developers.contaazul.com/open-api-docs/open-api-finance/parcelas/obterreceitasporfiltro).
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { caGet } = require("../lib/client");
const { handle, compact, str, money, todaySaoPaulo, addDays, daysBetween } = require("../lib/format");
const { resolveOwnCustomer } = require("../lib/customers");
const { UNPAID, shapeReceivable, shapeInstallment, getInstallment, installmentLine } = require("../lib/charges");
const { CUSTOMER_LOOKUP } = require("./customers");

const MAX_CHARGES = 15;
const MAX_LINK_LOOKUPS = 5;
const DEFAULT_DAYS_BACK = 180;
const DEFAULT_DAYS_AHEAD = 180;
const MAX_RANGE_DAYS = 365;

/** API status filter per tool status (Portuguese values from the docs). */
const STATUS_QUERY = {
  open: ["EM_ABERTO", "ATRASADO", "RECEBIDO_PARCIAL"],
  overdue: ["ATRASADO"],
  paid: ["RECEBIDO", "RECEBIDO_PARCIAL"],
  all: null,
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The due-date window: what was asked, else 180 days back to 180 days ahead. */
function dueWindow({ due_from, due_to }, today) {
  const from = str(due_from);
  const to = str(due_to);
  for (const d of [from, to]) {
    if (d && !DATE.test(d)) throw toolError("BAD_INPUT", `Dates must be YYYY-MM-DD, e.g. ${today}.`);
  }
  const start = from || (to ? addDays(to, -(MAX_RANGE_DAYS - 1)) : addDays(today, -DEFAULT_DAYS_BACK));
  const end = to || (from ? addDays(from, MAX_RANGE_DAYS - 1) : addDays(today, DEFAULT_DAYS_AHEAD));
  if (end < start) throw toolError("BAD_INPUT", "due_to must be on or after due_from.");
  if (daysBetween(start, end) >= MAX_RANGE_DAYS) {
    throw toolError("BAD_INPUT", "Conta Azul searches at most 365 days of due dates at a time. Narrow the dates.");
  }
  return { start, end };
}

function registerChargeTools(server) {
  server.tool(
    "conta_azul_list_customer_charges",
    "List the verified customer's receivables (charges) in Conta Azul with due date, amount and " +
      "status (open, overdue, paid, partially paid), plus the boleto or Pix payment link for unpaid " +
      "ones when the business issued one. Default: open charges due from 180 days ago to 180 days " +
      "ahead. Find the customer by CPF/CNPJ, email or phone, or customer_id.",
    {
      ...CUSTOMER_LOOKUP,
      status: z
        .enum(["open", "overdue", "paid", "all"])
        .optional()
        .describe("open (default: unpaid, including overdue), overdue, paid or all."),
      due_from: z.string().optional().describe("Earliest due date, YYYY-MM-DD, e.g. 2026-01-01."),
      due_to: z.string().optional().describe("Latest due date, YYYY-MM-DD (at most 365 days after due_from)."),
    },
    handle(async (args, extra) => {
      const today = todaySaoPaulo();
      const { start, end } = dueWindow(args, today);
      const person = await resolveOwnCustomer(callerIdentity(extra), args);
      const status = args.status || "open";

      const body = await caGet("/v1/financeiro/contas-a-receber", {
        ids_clientes: [person.id],
        data_vencimento_de: start,
        data_vencimento_ate: end,
        status: STATUS_QUERY[status],
        pagina: 1,
        tamanho_pagina: 50,
      });
      const list = (Array.isArray(body?.itens) ? body.itens : [])
        // The filter is by customer already; this keeps another customer's charge out whatever the API does.
        .filter((item) => !item.cliente?.id || item.cliente.id === person.id)
        .sort((a, b) => String(a.data_vencimento || "").localeCompare(String(b.data_vencimento || "")));
      const more = list.length > MAX_CHARGES;

      const charges = [];
      let lookups = 0;
      for (const item of list.slice(0, MAX_CHARGES)) {
        let charge = shapeReceivable(item, today);
        // The payment link lives on the installment's charges: read it for the first unpaid ones.
        if (UNPAID.has(charge.status) && lookups < MAX_LINK_LOOKUPS) {
          lookups += 1;
          const installment = await getInstallment(item.id);
          if (installment) {
            const full = shapeInstallment(installment, today);
            charge = compact({ ...charge, number: full.number, paymentMethod: full.paymentMethod, payment: full.payment });
          }
        }
        charges.push(charge);
      }

      const window = `due ${start} to ${end}`;
      if (!charges.length) {
        return {
          customer_id: person.id,
          charges: [],
          window: { from: start, to: end },
          summary: `No ${status === "all" ? "" : `${status} `}charges for ${str(person.nome) || "this customer"} ${window}.`,
        };
      }
      const unpaid = charges.filter((c) => UNPAID.has(c.status));
      const owed = unpaid.reduce((sum, c) => sum + (c.unpaid ?? c.total ?? 0), 0);
      return compact({
        customer_id: person.id,
        charges,
        window: { from: start, to: end },
        totalUnpaid: unpaid.length ? owed : null,
        more: more ? "More charges match; narrow the dates or the status." : null,
        summary:
          (unpaid.length ? `${unpaid.length} unpaid, ${money(owed)} in total. ` : "") +
          charges.map(installmentLine).join(" | "),
      });
    }),
  );
}

module.exports = { registerChargeTools, dueWindow };
