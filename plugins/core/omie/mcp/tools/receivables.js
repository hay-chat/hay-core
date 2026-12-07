/**
 * Receivables tool — "send me the boleto again", "what do I still owe?".
 *
 *   omie_list_receivables  (customer lookup) → ListarContasReceber (filtrar_cliente)
 *                          → ObterBoleto for up to 3 open titles that have a boleto
 *
 * Docs: https://app.omie.com.br/api/v1/financas/contareceber/ and
 * https://app.omie.com.br/api/v1/financas/contareceberboleto/ . ObterBoleto only
 * reads the boleto already issued (GerarBoleto, ProrrogarBoleto and
 * CancelarBoleto change it and are not used). Its link lasts 24 hours.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, compact } = require("../lib/format");
const { omieCallOrNull } = require("../lib/client");
const { yes, money, resolveCustomers, singleClient } = require("../lib/omie");
const { CUSTOMER_SHAPE } = require("./customers");

const MAX_TITLES = 15;
const MAX_BOLETO_LINKS = 3;

/** status_titulo (free text in Omie, e.g. "A VENCER", "ATRASADO", "RECEBIDO") → a stage. */
function titleStatus(raw) {
  const s = String(raw || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase();
  if (/CANCELAD/.test(s)) return "cancelled";
  if (/RECEBID|LIQUIDAD|PAGO|QUITAD/.test(s)) return "paid";
  if (/PARCIAL/.test(s)) return "partially_paid";
  if (/ATRASAD|VENCID/.test(s)) return "overdue";
  if (/VENCE HOJE/.test(s)) return "due_today";
  if (/A VENCER|ABERTO/.test(s)) return "open";
  return "unknown";
}

const OPEN_STAGES = new Set(["open", "due_today", "overdue", "partially_paid"]);

/** "dd/mm/aaaa" → sortable "aaaammdd". */
const sortableDate = (br) => String(br || "").split("/").reverse().join("");

async function boletoOf(title) {
  const res = await omieCallOrNull("financas/contareceberboleto", "ObterBoleto", {
    nCodTitulo: Number(title.codigo_lancamento_omie),
  });
  if (!res || (res.cCodStatus && String(res.cCodStatus) !== "0") || !res.cLinkBoleto) return null;
  return compact({
    url: res.cLinkBoleto,
    barcode: res.cCodBarras,
    number: res.cNumBoleto,
    linkValidFor: "24 hours",
  });
}

function registerReceivableTools(server) {
  server.tool(
    "omie_list_receivables",
    "List the customer's receivables (contas a receber: boletos and other titles) in Omie, by " +
      "CPF/CNPJ, email or phone: amount, due date, status (open, due_today, overdue, paid, " +
      "cancelled), the order or invoice number they belong to and, for up to 3 open titles " +
      "with a boleto, the boleto PDF link (valid 24 hours) and barcode. Open titles only " +
      "unless include_paid is true. Works only for the verified customer. It does not issue, " +
      "extend or cancel boletos.",
    {
      ...CUSTOMER_SHAPE,
      customer_id: z
        .string()
        .optional()
        .describe("Omie customer_id from omie_find_customer, when the customer has several."),
      include_paid: z
        .boolean()
        .optional()
        .describe("Also list paid and cancelled titles, newest due date first. Default false."),
    },
    handle(async (args, extra) => {
      const { clients } = await resolveCustomers(args, extra);
      const client = singleClient(clients, args.customer_id);
      const includePaid = args.include_paid === true;

      const res = await omieCallOrNull("financas/contareceber", "ListarContasReceber", {
        pagina: 1,
        registros_por_pagina: 50,
        apenas_importado_api: "N",
        filtrar_cliente: Number(client.codigo_cliente_omie),
        ordenar_por: "DATA_VENCIMENTO",
        ...(includePaid ? { ordem_descrescente: "S" } : { filtrar_apenas_titulos_em_aberto: "S" }),
      });
      // Omie filtered by customer already; keep another customer's bill (and boleto) out
      // whatever it returns.
      const titles = (res?.conta_receber_cadastro || []).filter(
        (t) => String(t.codigo_cliente_fornecedor) === String(client.codigo_cliente_omie),
      );
      if (!titles.length) {
        throw toolError(
          "NOT_FOUND",
          includePaid
            ? "This customer has no receivables in Omie."
            : "This customer has nothing open to pay in Omie. Call again with include_paid to " +
                "see paid titles.",
        );
      }

      const rows = titles.slice(0, MAX_TITLES).map((t) => {
        const stage = titleStatus(t.status_titulo);
        return {
          title: t,
          row: compact({
            receivable_id: t.codigo_lancamento_omie,
            document: t.numero_documento,
            installment: t.numero_parcela,
            amount: money(t.valor_documento),
            currency: "BRL",
            issuedAt: t.data_emissao,
            dueDate: t.data_vencimento,
            status: stage,
            statusLabel: t.status_titulo,
            orderNumber: t.numero_pedido,
            invoiceNumber: t.numero_documento_fiscal,
            hasBoleto: yes(t.boleto?.cGerado),
          }),
        };
      });

      // Boleto links one at a time, open titles only, so ObterBoleto stays far below
      // Omie's per-method limits. A missing link does not fail the whole list.
      let linked = 0;
      for (const { title, row } of rows) {
        if (linked >= MAX_BOLETO_LINKS || !row.hasBoleto || !OPEN_STAGES.has(row.status)) continue;
        linked += 1;
        try {
          const boleto = await boletoOf(title);
          if (boleto) row.boleto = boleto;
          else row.boletoUnavailable = true;
        } catch (err) {
          row.boletoUnavailable = true;
          console.error("[omie] boleto link failed:", err?.message || err);
        }
      }

      const list = rows.map((r) => r.row);
      const open = list.filter((r) => OPEN_STAGES.has(r.status));
      const overdue = open.filter((r) => r.status === "overdue");
      const openTotal = open.reduce((sum, r) => sum + (r.amount || 0), 0);
      const nextDue = open
        .map((r) => r.dueDate)
        .filter(Boolean)
        .sort((a, b) => sortableDate(a).localeCompare(sortableDate(b)))[0];
      return {
        customer_id: client.codigo_cliente_omie,
        receivables: list,
        moreReceivables: titles.length > list.length ? titles.length - list.length : undefined,
        summary:
          (open.length
            ? `${open.length} open title${open.length === 1 ? "" : "s"}, R$ ${openTotal.toFixed(2)} in total` +
              (overdue.length ? `, ${overdue.length} overdue` : "") +
              (nextDue ? `; next due ${nextDue}.` : ".")
            : "No open titles.") +
          (list.some((r) => r.boleto)
            ? " Boleto links are included; they expire after 24 hours, so share them now."
            : ""),
      };
    }),
  );
}

module.exports = { registerReceivableTools, titleStatus };
