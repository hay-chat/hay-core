/**
 * Sales (vendas) tools.
 *
 *   conta_azul_list_customer_sales  customer → GET /v1/venda/busca?ids_clientes=
 *   conta_azul_get_sale             GET /v1/venda/busca?numeros= | GET /v1/venda/{id}
 *                                   → GET /v1/pessoas/{id} (ownership)
 *                                   → GET /v1/venda/{id}/itens
 *                                   → GET /v1/financeiro/parcelas?id_evento= (installments + payment links)
 *
 * OpenAPI "Vendas": https://developers.contaazul.com/docs/sales-apis-openapi
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, digits, SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { caGet, caGetOrNull } = require("../lib/client");
const { handle, compact, str, num, day, money } = require("../lib/format");
const { resolveOwnCustomer, getPerson, assertPersonAccess, mayAccessPerson } = require("../lib/customers");
const { shapeInstallment, installmentsOfEvent, installmentLine } = require("../lib/charges");
const { CUSTOMER_LOOKUP } = require("./customers");

const MAX_SALES = 10;
const MAX_ITEMS = 30;

/** Sale situation (situacao.nome) in words the agent can relay. */
const SITUATION = {
  EM_ANDAMENTO: "in_progress",
  APROVADO: "approved",
  FATURADO: "invoiced",
  CANCELADO: "cancelled",
  ORCAMENTO: "quote",
  ORCAMENTO_ACEITO: "quote_accepted",
  ORCAMENTO_RECUSADO: "quote_declined",
  CONTRATO: "contract",
  VENDA: "sale",
};

const STATUS_FILTERS = {
  open: ["in_progress", "approved", "quote", "quote_accepted"],
  invoiced: ["invoiced"],
  cancelled: ["cancelled"],
};

function situation(raw) {
  const name = String(raw?.nome || "").toUpperCase();
  return SITUATION[name] || str(raw?.descricao) || (name ? name.toLowerCase() : null);
}

function shapeSaleSummary(sale) {
  return compact({
    sale_id: sale.id,
    number: num(sale.numero),
    date: day(sale.data),
    total: num(sale.total),
    currency: "BRL",
    status: situation(sale.situacao),
    statusText: str(sale.situacao?.descricao),
    type: str(sale.tipo),
    origin: str(sale.origem),
  });
}

const SALE_REF = {
  number: z
    .union([z.string(), z.number()])
    .optional()
    .describe("Sale number the customer has, e.g. 1042 or \"venda #1042\"."),
  sale_id: z.string().optional().describe("Conta Azul sale id from an earlier answer, when known."),
  document: z
    .string()
    .optional()
    .describe("CPF or CNPJ the customer gave, checked in addition to the email or phone (never on its own)."),
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
};

/**
 * Resolve a sale reference to the full sale (GET /v1/venda/{id}). Returns
 * `{ sale }`, or `{ candidates }` (search rows) when several sales share the
 * number: resolveSaleFor decides what the caller may learn about them.
 */
async function resolveSale({ number, sale_id }) {
  if (str(sale_id)) {
    const sale = await caGetOrNull(`/v1/venda/${encodeURIComponent(sale_id.trim())}`);
    if (!sale) throw toolError("NOT_FOUND", `No Conta Azul sale has id ${sale_id}. Ask the customer for the sale number.`);
    return { sale };
  }
  const n = digits(number);
  if (!n) throw toolError("BAD_INPUT", "Give the sale number the customer has (e.g. 1042).");

  const found = (await caGet("/v1/venda/busca", { numeros: [n], pagina: 1, tamanho_pagina: 10 }))?.itens || [];
  const matches = found.filter((s) => String(s.numero) === n);
  if (!matches.length) {
    throw toolError(
      "NOT_FOUND",
      `No sale number ${n} was found in Conta Azul. Ask the customer to check the number on their ` +
        "receipt or email, or list their sales with conta_azul_list_customer_sales.",
    );
  }
  if (matches.length > 1) return { candidates: matches, number: n };
  const sale = await caGetOrNull(`/v1/venda/${encodeURIComponent(matches[0].id)}`);
  if (!sale) throw toolError("NOT_FOUND", `Sale ${n} could not be opened in Conta Azul. Try again shortly.`);
  return { sale };
}

const personOfSale = (sale) => getPerson(sale.cliente?.uuid || sale.venda?.id_cliente);

/**
 * Several sales share the number. Staff get the candidates to pick from.
 * Anyone else learns nothing about sales that are not theirs: the candidates
 * whose customer matches the caller are kept; one left is the sale, several
 * are listed, none gives only the count.
 */
async function pickCandidate(candidates, n, args, identity) {
  const ask = "Ask the customer for the date or the total to tell them apart, then call again with sale_id.";
  if (identity.trust === "staff") {
    throw toolError("PRECONDITION", `${candidates.length} Conta Azul sales have number ${n}. ${ask}`, {
      details: { matches: candidates.slice(0, 5).map(shapeSaleSummary) },
    });
  }
  const theirs = [];
  for (const row of candidates.slice(0, 5)) {
    const sale = await caGetOrNull(`/v1/venda/${encodeURIComponent(row.id)}`);
    if (!sale) continue;
    const person = await personOfSale(sale);
    if (mayAccessPerson(identity, person, args)) theirs.push({ row, sale, person });
  }
  if (theirs.length === 1) return theirs[0];
  if (theirs.length > 1) {
    throw toolError("PRECONDITION", `${theirs.length} of this customer's sales have number ${n}. ${ask}`, {
      details: { matches: theirs.map((t) => shapeSaleSummary(t.row)) },
    });
  }
  // Same answers as for a single sale, so the count is all that is revealed.
  const given = args.email || args.phone;
  throw toolError(
    "PRECONDITION",
    `${candidates.length} Conta Azul sales have number ${n}. ` +
      (given
        ? "None of them matches the details given. Do not reveal or hint at anything about them; " +
          "ask the customer to confirm the email or phone the business has for them, or hand off."
        : "Ask the customer for the email or phone the business has for them first."),
    { details: { reason: given ? "IDENTITY_MISMATCH" : "IDENTITY_REQUIRED", count: candidates.length } },
  );
}

/** The sale and its customer, once the caller has shown it is theirs (or is staff). */
async function resolveSaleFor(args, identity) {
  const resolved = await resolveSale(args);
  if (resolved.candidates) return pickCandidate(resolved.candidates, resolved.number, args, identity);
  const person = await personOfSale(resolved.sale);
  assertPersonAccess(identity, person, args);
  return { sale: resolved.sale, person };
}

function shapeSale(sale, items, installments) {
  const v = sale.venda || {};
  const value = v.composicao_valor || {};
  return compact({
    sale_id: v.id,
    number: num(v.numero),
    date: day(v.data_compromisso),
    status: situation(v.situacao),
    statusText: str(v.situacao?.descricao),
    pending: v.tipo_pendencia?.nome && v.tipo_pendencia.nome !== "NENHUMA" ? str(v.tipo_pendencia.descricao) || v.tipo_pendencia.nome : null,
    customer: str(sale.cliente?.nome),
    seller: str(sale.vendedor?.nome),
    totals: compact({
      gross: num(value.valor_bruto),
      discount: num(value.desconto),
      shipping: num(value.frete),
      net: num(value.valor_liquido),
      currency: "BRL",
    }),
    paymentMethod: str(v.condicao_pagamento?.tipo_pagamento)?.toLowerCase(),
    // Never the cost price.
    items: items.slice(0, MAX_ITEMS).map((i) =>
      compact({
        name: str(i.nome),
        description: str(i.descricao),
        type: str(i.tipo)?.toLowerCase(),
        quantity: num(i.quantidade),
        unitPrice: num(i.valor),
      }),
    ),
    installments,
  });
}

function registerSaleTools(server) {
  server.tool(
    "conta_azul_list_customer_sales",
    "List the verified customer's sales in Conta Azul, newest first (max 10): sale number, date, " +
      "total and status (in progress, approved, invoiced, cancelled, quote). Find the customer by " +
      "CPF/CNPJ, email or phone, or customer_id. Open one with conta_azul_get_sale.",
    {
      ...CUSTOMER_LOOKUP,
      status: z
        .enum(["all", "open", "invoiced", "cancelled"])
        .optional()
        .describe("Only sales in this state. Default all."),
    },
    handle(async (args, extra) => {
      const person = await resolveOwnCustomer(callerIdentity(extra), args);
      const body = await caGet("/v1/venda/busca", {
        ids_clientes: [person.id],
        campo_ordenado_descendente: "DATA",
        pagina: 1,
        tamanho_pagina: 20,
      });
      let sales = (Array.isArray(body?.itens) ? body.itens : [])
        // The filter is by customer already; this keeps another customer's sale out whatever the API does.
        .filter((s) => !s.cliente?.id || s.cliente.id === person.id)
        .map(shapeSaleSummary);
      const wanted = STATUS_FILTERS[args.status || "all"];
      if (wanted) sales = sales.filter((s) => wanted.includes(s.status));
      const more = sales.length > MAX_SALES || (body?.total_itens ?? 0) > 20;
      sales = sales.slice(0, MAX_SALES);

      if (!sales.length) {
        return {
          customer_id: person.id,
          sales: [],
          summary: `No ${args.status && args.status !== "all" ? `${args.status} ` : ""}sales found for ${str(person.nome) || "this customer"} in Conta Azul.`,
        };
      }
      return compact({
        customer_id: person.id,
        sales,
        more: more ? "Older sales exist; ask the customer for the sale number to open a specific one." : null,
        summary: sales
          .map((s) => `Sale ${s.number ?? "?"} of ${s.date || "?"}: ${money(s.total) || "no total"}, ${(s.status || "unknown").replace("_", " ")}`)
          .join(" | "),
      });
    }),
  );

  server.tool(
    "conta_azul_get_sale",
    "Open one Conta Azul sale by its number (or sale_id): status, items with prices, totals, payment " +
      "method and its installments with status and boleto/Pix payment link. The customer must be " +
      "verified, or give the email or phone the business has for them (a CPF/CNPJ alone is not " +
      "enough).",
    SALE_REF,
    handle(async (args, extra) => {
      const { sale } = await resolveSaleFor(args, callerIdentity(extra));

      const saleId = sale.venda?.id;
      const itemsBody = saleId ? await caGetOrNull(`/v1/venda/${encodeURIComponent(saleId)}/itens`, { pagina: 1, tamanho_pagina: 50 }) : null;
      const items = Array.isArray(itemsBody?.itens) ? itemsBody.itens : [];
      const installments = (await installmentsOfEvent(sale.evento_financeiro?.id)).map((p) => shapeInstallment(p));
      const shaped = shapeSale(sale, items, installments);

      const head =
        `Sale ${shaped.number ?? ""} of ${shaped.date || "?"}: ${money(shaped.totals?.net) || "no total"}, ` +
        `${(shaped.status || "unknown").replace("_", " ")}${shaped.pending ? ` (pending: ${shaped.pending})` : ""}.`;
      return {
        sale: shaped,
        summary: installments.length ? `${head} ${installments.map(installmentLine).join(" | ")}` : head,
      };
    }),
  );
}

module.exports = { registerSaleTools, shapeSaleSummary, SITUATION };
