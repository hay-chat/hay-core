/**
 * Invoice tool — "where is my nota fiscal", "send me the DANFE".
 *
 *   olisterp_get_invoice  GET /notas?numero|numeroPedidoEcommerce (tipo S) → GET /notas/{id}
 *                         (+ GET /notas/{id}/link), or the order's invoice
 *
 * Issuing, cancelling or correcting invoices stays with the merchant: those are
 * tax events reported to SEFAZ.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  assertRecordAccess,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { olistGetOrNull } = require("../lib/client");
const { handle, compact } = require("../lib/format");
const {
  digits,
  contactsOf,
  olistList,
  resolveOrder,
  orderAccess,
  shapeInvoice,
  invoiceLinkOf,
  invoiceStatus,
  parseOrderReference,
} = require("../lib/olist");

const notFound = (what) =>
  toolError(
    "NOT_FOUND",
    `No invoice (nota fiscal) was found for ${what}. If the order is not invoiced yet, ` +
      "olisterp_get_order shows its status; otherwise ask the customer to check the number.",
  );

/** The outgoing invoice for an invoice number or an order reference. */
async function findInvoice({ invoice_number, reference, order_id }, access) {
  if (invoice_number && invoice_number.trim()) {
    const number = digits(invoice_number);
    if (!number) throw toolError("BAD_INPUT", "The invoice number should be digits, e.g. 4127.");
    const found = await olistList("/notas", { numero: number, tipo: "S", limit: 5 });
    if (found.length > 1) {
      throw toolError(
        "BAD_INPUT",
        `More than one invoice has number ${number} (different series). Ask the customer for ` +
          "the order number instead and call again with reference.",
        { details: { matches: found.map((n) => compact({ number: n.numero, series: n.serie })) } },
      );
    }
    const invoice = found.length ? await olistGetOrNull(`/notas/${found[0].id}`) : null;
    if (!invoice) throw notFound(`number ${number}`);
    return invoice;
  }

  if (!reference && !order_id) {
    throw toolError(
      "BAD_INPUT",
      "Give the invoice number, or the order number so the order's invoice can be found.",
    );
  }

  // An e-commerce / marketplace number can be searched on invoices directly;
  // otherwise go through the order.
  if (reference && !/^\d{1,9}$/.test(parseOrderReference(reference))) {
    const ref = parseOrderReference(reference);
    const found = await olistList("/notas", { numeroPedidoEcommerce: ref, tipo: "S", limit: 5 });
    const live = found.filter((n) => invoiceStatus(n.situacao).stage !== "cancelled");
    const pick = live[0] || found[0];
    if (pick) {
      const invoice = await olistGetOrNull(`/notas/${pick.id}`);
      if (invoice) return invoice;
    }
  }

  const order = await resolveOrder({ reference, order_id }, access);
  const invoiceId = order.notaFiscal?.id || order.idNotaFiscal;
  const invoice = invoiceId ? await olistGetOrNull(`/notas/${invoiceId}`) : null;
  if (!invoice) {
    throw toolError(
      "NOT_FOUND",
      `Order ${order.numeroPedido} has no invoice (nota fiscal) yet. Invoices are issued ` +
        "before the order ships; olisterp_get_order shows where it is.",
    );
  }
  return invoice;
}

function registerInvoiceTools(server) {
  server.tool(
    "olisterp_get_invoice",
    "Get the invoice (nota fiscal, NF-e) of a purchase from Olist ERP (Tiny), by the invoice " +
      "number or by the order / store / marketplace order number: number and series, status " +
      "(pending, awaiting_sefaz, authorized, rejected, denied, cancelled), access key (chave " +
      "de acesso), issue date, total, carrier tracking, and the DANFE link once authorized. " +
      "Unless the customer is verified, pass the email or phone they gave: it must match the " +
      "invoice.",
    {
      invoice_number: z.string().optional().describe("Invoice (nota fiscal) number, e.g. 4127."),
      reference: z
        .string()
        .optional()
        .describe(
          "Order number or store/marketplace order number, when there is no invoice number.",
        ),
      order_id: z.string().optional().describe("Internal Olist ERP order id."),
      email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
      phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const invoice = await findInvoice(args, orderAccess(identity, args));
      assertRecordAccess(identity, contactsOf(invoice.cliente), args);

      const link = await invoiceLinkOf(invoice.id, invoice.situacao);
      const shaped = {
        ...shapeInvoice(invoice, link),
        ...compact({
          shipping: compact({
            trackingCode: invoice.codigoRastreamento,
            trackingUrl: invoice.urlRastreamento,
            volumes: invoice.qtdVolumes,
          }),
          ecommerceOrderNumber: invoice.ecommerce?.numeroPedidoEcommerce,
          items: (invoice.itens || [])
            .slice(0, 30)
            .map((i) =>
              compact({ code: i.codigo, description: i.descricao, quantity: i.quantidade }),
            ),
        }),
      };
      const status = invoiceStatus(invoice.situacao);
      shaped.summary =
        `Invoice ${invoice.numero ?? invoice.id}` +
        (invoice.serie ? ` (series ${invoice.serie})` : "") +
        `: ${status.label}` +
        (invoice.dataEmissao ? `, issued ${invoice.dataEmissao}` : "") +
        (link ? ". The DANFE link can be shared with the customer." : ".") +
        (status.stage === "authorized"
          ? ""
          : status.stage === "cancelled"
            ? " It was cancelled; the order may have a newer invoice (olisterp_get_order)."
            : " It is not authorized by SEFAZ yet, so there is no DANFE to send.");
      return shaped;
    }),
  );
}

module.exports = { registerInvoiceTools };
