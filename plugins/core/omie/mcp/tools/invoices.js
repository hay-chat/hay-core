/**
 * Invoice tool — "where is my nota fiscal?", "send me the DANFE / XML".
 *
 *   omie_get_invoice  ConsultarNF (nNF [+ serie] | nIdPedido of the order) →
 *                     ConsultarCliente (ownership) → ObterNfe (DANFE PDF + portal links)
 *
 * Issuing, cancelling or correcting an NF-e stays with the merchant: those are
 * tax events reported to SEFAZ. The XML itself is not returned (it is large and
 * holds the full tax record); the Omie portal link offers both PDF and XML.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  assertRecordAccess,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { handle, compact } = require("../lib/format");
const {
  digits,
  contactsOf,
  getClient,
  consultInvoice,
  invoiceStatus,
  invoiceDocuments,
  orderStatus,
  money,
} = require("../lib/omie");
const { resolveOrderFor } = require("./orders");

async function findInvoice(args, extra) {
  if (args.invoice_number && args.invoice_number.trim()) {
    const number = digits(args.invoice_number);
    if (!number) throw toolError("BAD_INPUT", "The invoice number should be digits, e.g. 4127.");
    const param = { nNF: String(Number(number)) };
    if (args.series && digits(args.series)) param.serie = String(Number(digits(args.series)));
    const nf = await consultInvoice(param);
    if (!nf) {
      throw toolError(
        "NOT_FOUND",
        `No outgoing NF-e number ${Number(number)} was found in Omie. Ask the customer to check ` +
          "the number, or look it up by the order number instead.",
      );
    }
    return nf;
  }

  if (!args.reference && !args.order_id) {
    throw toolError(
      "BAD_INPUT",
      "Give the invoice (NF-e) number, or the order number so the order's invoice can be found.",
    );
  }
  const order = await resolveOrderFor(args, extra);
  const nf = await consultInvoice({ nIdPedido: Number(order.cabecalho.codigo_pedido) });
  if (!nf) {
    const status = orderStatus(order);
    throw toolError(
      "NOT_FOUND",
      `Order ${order.cabecalho.numero_pedido} has no NF-e yet (status: ${status.label}). The ` +
        "invoice is issued when the order is billed; omie_get_order shows where it is.",
    );
  }
  return nf;
}

function registerInvoiceTools(server) {
  server.tool(
    "omie_get_invoice",
    "Get the NF-e (nota fiscal) of a purchase from Omie, by the invoice number (and series, if " +
      "the customer has it) or by the order number / order_id: number, series, status (issued, " +
      "cancelled, denied, voided), access key (chave de acesso), issue date, total, items, and " +
      "the DANFE PDF link plus the Omie portal link where the XML can be downloaded. Unless the " +
      "customer is verified, pass the email or phone they gave: it must match the customer on " +
      "the invoice.",
    {
      invoice_number: z.string().optional().describe("NF-e number, e.g. 4127."),
      series: z.string().optional().describe("NF-e series, e.g. 1. Only with invoice_number."),
      reference: z
        .string()
        .optional()
        .describe("Order number shown in Omie, when there is no invoice number."),
      order_id: z.string().optional().describe("Internal Omie order id."),
      email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
      phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
    },
    handle(async (args, extra) => {
      const nf = await findInvoice(args, extra);
      const clientId = nf.nfDestInt?.nCodCli;
      const client = clientId ? await getClient(clientId) : null;
      assertRecordAccess(callerIdentity(extra), contactsOf(client), args);

      const ide = nf.ide || {};
      const status = invoiceStatus(nf);
      const links = await invoiceDocuments(nf);
      const items = (nf.det || []).map((d) => d.prod || {});
      const shaped = compact({
        invoice_id: nf.compl?.nIdNF,
        number: ide.nNF,
        series: ide.serie,
        status: status.stage,
        statusLabel: status.label,
        accessKey: nf.compl?.cChaveNFe,
        issuedAt: ide.dEmi,
        shippedAt: ide.dSaiEnt,
        cancelledAt: ide.dCan,
        total: money(nf.total?.ICMSTot?.vNF),
        currency: "BRL",
        order_id: nf.compl?.nIdPedido || null,
        items: items.slice(0, 30).map((p) =>
          compact({ code: p.cProd, description: p.xProd, quantity: p.qCom, total: money(p.vProd) }),
        ),
        danfeUrl: links?.danfeUrl,
        portalUrl: links?.portalUrl,
      });
      shaped.summary =
        `NF-e ${ide.nNF ?? shaped.invoice_id}` +
        (ide.serie ? ` (series ${ide.serie})` : "") +
        `: ${status.label}` +
        (ide.dEmi ? `, issued ${ide.dEmi}` : "") +
        (status.stage !== "issued"
          ? status.stage === "cancelled"
            ? ". It was cancelled; there is no DANFE to send. Hand off if the customer needs a new one."
            : ". There is no DANFE to send for it."
          : links?.danfeUrl
            ? ". The DANFE link can be shared; the portal link also has the XML."
            : ". Omie did not return a DANFE link; the store's team can send it.");
      return shaped;
    }),
  );
}

module.exports = { registerInvoiceTools };
