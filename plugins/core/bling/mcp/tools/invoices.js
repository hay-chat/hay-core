/**
 * Invoice tool: "send me my nota fiscal" / "was my NF-e issued?".
 *
 *   bling_get_invoice   by order: the order's notaFiscal.id → GET /nfe/{id}
 *                       by invoice: GET /nfe?numero=&serie= | ?chaveAcesso= → GET /nfe/{id}
 *
 * The DANFE / PDF links are only returned for an authorized invoice.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, digits, SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { blingApi } = require("../lib/client");
const { handle, compact, str } = require("../lib/format");
const { resolveOrderFor, assertOrderAccess, data } = require("../lib/lookups");
const { shapeInvoice, getInvoice } = require("../lib/orders");

/** Find a sales invoice (tipo 1 = saída) by its number (and series) or its 44-digit access key. */
async function findInvoice({ invoice_number, series }) {
  const ref = digits(invoice_number);
  if (!ref) throw toolError("BAD_INPUT", "Give the invoice number or its 44-digit access key.");
  const query = ref.length === 44 ? { chaveAcesso: ref } : { numero: ref, serie: digits(series) || undefined, tipo: 1 };
  const list = data(await blingApi("GET", "/nfe", { query })) || [];
  if (!list.length) {
    throw toolError(
      "NOT_FOUND",
      `No invoice ${invoice_number} was found in Bling. Ask for the order number instead and ` +
        "call again with order.",
    );
  }
  if (list.length > 1) {
    throw toolError(
      "PRECONDITION",
      `${list.length} invoices have number ${ref} (different series). Ask the customer for the ` +
        "series printed on the DANFE, or for the order number.",
    );
  }
  const invoice = await getInvoice(list[0].id);
  if (!invoice) throw toolError("NOT_FOUND", `Invoice ${ref} could not be opened in Bling.`);
  return invoice;
}

function registerInvoiceTools(server) {
  server.tool(
    "bling_get_invoice",
    "Get the invoice (NF-e) of an order, or an invoice by its number or access key: number, " +
      "series, state (authorized, pending, rejected, cancelled…), issue date, access key, total and " +
      "the DANFE/PDF link (only once authorized). Give either order (the customer's order number) " +
      "or invoice_number. The customer must be verified, or give the email or phone on the " +
      "order.",
    {
      order: z
        .string()
        .optional()
        .describe("The customer's order number (store, marketplace or Bling number)."),
      order_id: z.union([z.string(), z.number()]).optional().describe("Bling order id, if known."),
      invoice_number: z
        .string()
        .optional()
        .describe("The NF-e number (e.g. 6541) or the 44-digit access key (chave de acesso)."),
      series: z.string().optional().describe("The NF-e series, when the customer has it (e.g. 1)."),
      email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
      phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
      document: z
        .string()
        .optional()
        .describe("Optional CPF or CNPJ the customer gave; checked in addition to the email or phone."),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);

      if (!args.order && !args.order_id) {
        if (!args.invoice_number) {
          throw toolError("BAD_INPUT", "Give the customer's order number or the invoice number.");
        }
        const invoice = await findInvoice(args);
        const onInvoice = invoice.contato || {};
        assertOrderAccess(
          identity,
          { email: onInvoice.email, telefone: onInvoice.telefone, numeroDocumento: onInvoice.numeroDocumento },
          args,
        );
        const shaped = shapeInvoice(invoice);
        return { invoice: shaped, summary: invoiceSentence(shaped) };
      }

      const { order } = await resolveOrderFor(args, identity);
      const invoice = await getInvoice(order.notaFiscal?.id);
      if (!invoice) {
        return {
          order_id: order.id,
          number: order.numero,
          invoice: null,
          summary:
            `Order ${order.numero} has no invoice (NF-e) in Bling yet. Stores usually issue it ` +
            "when the order is dispatched.",
        };
      }
      const shaped = shapeInvoice(invoice);
      return compact({
        order_id: order.id,
        number: order.numero,
        invoice: shaped,
        summary: `Order ${order.numero}: ${invoiceSentence(shaped)}`,
      });
    }),
  );
}

function invoiceSentence(invoice) {
  const head = `NF-e ${str(invoice.number) || "(no number yet)"}${invoice.series ? ` series ${invoice.series}` : ""}`;
  const link = invoice.danfeUrl || invoice.pdfUrl;
  return `${head}: ${invoice.stateDescription || invoice.state}` + (link ? ` DANFE: ${link}` : "");
}

module.exports = { registerInvoiceTools };
