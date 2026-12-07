/**
 * Send a PayPal invoice: the PayPal way to ask a customer for money with a
 * link they can pay by PayPal or card. Bills the customer, moves no money out.
 *
 *   paypal_send_invoice   POST /v2/invoicing/search-invoices (reuse an open one for the same
 *                         reference), POST /v2/invoicing/invoices, POST …/{id}/send,
 *                         GET …/{id} (recipient_view_url)
 *
 * @see https://developer.paypal.com/docs/api/invoicing/v2/
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { toCents, fromCents } = require("@hay/plugin-sdk/payment-provider");
const { callerIdentity, sameEmail } = require("@hay/plugin-sdk/identity");
const { paypalApi, PayPalApiError } = require("../lib/client");
const { amountValue } = require("./payments");

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const MAX_ITEMS = 20;
/** Statuses of an invoice the customer can still pay. */
const OPEN = new Set(["SENT", "UNPAID", "PARTIALLY_PAID", "SCHEDULED"]);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function summarize(invoice) {
  return {
    invoiceId: invoice.id,
    invoiceNumber: invoice.detail?.invoice_number || null,
    status: invoice.status || null,
    amount: invoice.amount?.value !== undefined ? Number(invoice.amount.value) : null,
    currency: invoice.amount?.currency_code || invoice.detail?.currency_code || null,
    paymentUrl: invoice.detail?.metadata?.recipient_view_url || null,
    dueDate: invoice.detail?.payment_term?.due_date || null,
  };
}

/** An open invoice already sent to this email for this reference (search-invoices). */
async function existingOpenInvoice(email, reference, currency) {
  const res = await paypalApi("POST", "/v2/invoicing/search-invoices", {
    query: { page: 1, page_size: 20 },
    body: { recipient_email: email, reference, currency_code: currency },
  });
  return (res?.items || []).find((i) => OPEN.has(String(i.status || "").toUpperCase())) || null;
}

function registerInvoiceTools(server) {
  server.registerTool(
    "paypal_send_invoice",
    {
      description:
        "Send the customer a PayPal invoice they can pay online by PayPal or card, and get its " +
        "payment link. Confirm the amount, what it is for and the email with the customer first. " +
        "Pass reference (an order or booking number) so asking twice returns the same open " +
        "invoice instead of a second one. PayPal emails the invoice to the customer.",
      inputSchema: {
        email: z.string().describe("Customer's email; PayPal sends the invoice there."),
        currency: z.string().regex(/^[A-Za-z]{3}$/).describe('Currency code, e.g. "USD", "EUR", "BRL".'),
        items: z
          .array(
            z.object({
              name: z.string().min(1).max(200).describe('What is billed, e.g. "2-hour consultation".'),
              quantity: z.number().positive().optional().describe("Quantity (default 1)."),
              unit_price: z.number().positive().describe("Price per unit in the currency, e.g. 75.5."),
            }),
          )
          .min(1)
          .max(MAX_ITEMS)
          .describe("Lines of the invoice."),
        reference: z
          .string()
          .max(120)
          .optional()
          .describe('Order or booking number this invoice is for, e.g. "1042".'),
        customer_name: z.string().max(140).optional().describe("Customer's name, as they gave it."),
        note: z.string().max(4000).optional().describe("Note shown to the customer on the invoice."),
        due_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Due date YYYY-MM-DD. Omit for due on receipt."),
      },
    },
    async (args, extra) => {
      try {
        const email = args.email.trim();
        if (!EMAIL.test(email)) {
          throw toolError("BAD_INPUT", `"${args.email}" is not an email address. Ask the customer for it again.`);
        }
        const currency = args.currency.toUpperCase();
        const reference = args.reference?.trim() || null;

        if (reference) {
          const existing = await existingOpenInvoice(email, reference, currency);
          if (existing) {
            // An invoice someone else may have been sent: its link, amount and number go only
            // to staff or the verified customer whose email it was sent to.
            const identity = callerIdentity(extra);
            const theirs =
              identity.trust === "staff" ||
              (identity.trust === "verified" && sameEmail(identity.email, email));
            if (!theirs) {
              return ok({
                alreadySent: true,
                summary:
                  `An open invoice for ${reference} was already emailed to this address. Ask the ` +
                  "customer to pay it from that email; do not send another.",
              });
            }
            const full = await paypalApi("GET", `/v2/invoicing/invoices/${encodeURIComponent(existing.id)}`);
            const s = summarize(full);
            return ok({
              ...s,
              alreadySent: true,
              summary:
                `An open invoice for ${reference} was already sent to this email ` +
                `(${s.currency} ${s.amount}). Share its link instead of sending another.`,
            });
          }
        }

        let totalCents = 0;
        const items = args.items.map((item) => {
          const unitCents = toCents(item.unit_price);
          const quantity = item.quantity ?? 1;
          totalCents += Math.round(unitCents * quantity);
          return {
            name: item.name.trim(),
            quantity: String(quantity),
            unit_amount: { currency_code: currency, value: amountValue(unitCents, currency) },
          };
        });

        const billingInfo = { email_address: email };
        if (args.customer_name?.trim()) billingInfo.name = { full_name: args.customer_name.trim() };
        const detail = {
          currency_code: currency,
          payment_term: args.due_date
            ? { term_type: "DUE_ON_DATE_SPECIFIED", due_date: args.due_date }
            : { term_type: "DUE_ON_RECEIPT" },
        };
        if (reference) detail.reference = reference;
        if (args.note?.trim()) detail.note = args.note.trim();

        let created;
        try {
          created = await paypalApi("POST", "/v2/invoicing/invoices", {
            body: { detail, primary_recipients: [{ billing_info: billingInfo }], items },
            headers: { Prefer: "return=representation" },
          });
        } catch (err) {
          if (err?.code === "OUTCOME_UNKNOWN") {
            throw toolError(
              "OUTCOME_UNKNOWN",
              "PayPal did not confirm whether the invoice was created. Do not send another; " +
                (reference ? "call this tool again with the same reference to find it." : "hand off."),
            );
          }
          throw err;
        }
        const invoiceId = created?.id;
        if (!invoiceId) throw toolError("INTERNAL", "PayPal created the invoice but returned no id. Hand off.");

        try {
          await paypalApi("POST", `/v2/invoicing/invoices/${encodeURIComponent(invoiceId)}/send`, {
            body: { send_to_recipient: true, send_to_invoicer: false },
          });
        } catch (err) {
          const status = err instanceof PayPalApiError ? err.status : null;
          throw toolError(
            err?.code === "OUTCOME_UNKNOWN" ? "OUTCOME_UNKNOWN" : "PROVIDER_REFUSED",
            `PayPal created draft invoice ${invoiceId} but did not confirm sending it` +
              (status ? ` (HTTP ${status})` : "") +
              ". Hand off so the team sends or deletes the draft in PayPal; do not create another.",
            { details: { invoiceId } },
          );
        }

        const sent = await paypalApi("GET", `/v2/invoicing/invoices/${encodeURIComponent(invoiceId)}`);
        const s = summarize(sent);
        return ok({
          ...s,
          total: fromCents(totalCents),
          summary:
            `Sent PayPal invoice ${s.invoiceNumber || invoiceId} for ${currency} ` +
            `${fromCents(totalCents).toFixed(2)} to ${email}.` +
            (s.paymentUrl ? " The customer can pay from the email or the link." : ""),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerInvoiceTools };
