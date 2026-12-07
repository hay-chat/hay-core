/**
 * The payment_provider contract tools for Iugu
 * (@hay/plugin-sdk/payment-provider, README.md there), plus the second copy of
 * an invoice with a new due date.
 *
 *   iugu_get_payment        GET  /v1/invoices/{id}
 *   iugu_find_payments      GET  /v1/invoices/{id}, /v1/resource_search?query_field=order_id|external_id
 *   iugu_resend_payment     GET  /v1/invoices/{id} (+ /v1/customers/{id} for the identity gate):
 *                                Pix copy-paste code, boleto line + PDF, invoice page link
 *   iugu_duplicate_invoice  GET  /v1/invoices/{id}; POST /v1/invoices/{id}/duplicate
 *                                (2ª via of a pending invoice / reissue of an expired one:
 *                                Iugu cancels the original and creates a new invoice)
 *   iugu_refund             GET  /v1/invoices/{id}; POST /v1/invoices/{id}/refund
 *   iugu_refund_status      GET  /v1/invoices/{id}
 *
 * Refund rules from Iugu: card in full or in part within 180 days of payment;
 * Pix in full only within 90 days; boleto cannot be refunded through Iugu (the
 * business returns the money by bank transfer). Iugu has no idempotency key, so
 * a refund is guarded by the contract's bound and duplicate check, and no POST
 * is replayed after a timeout or 5xx (OUTCOME_UNKNOWN).
 *
 * @see https://dev.iugu.com/reference/buscar-fatura
 * @see https://dev.iugu.com/reference/buscar-fatura-por-ids-externos
 * @see https://dev.iugu.com/reference/gerar-segunda-via
 * @see https://dev.iugu.com/reference/reemissao-de-fatura-expirada
 * @see https://dev.iugu.com/reference/reembolsar-fatura
 * @see https://dev.iugu.com/docs/realizar-o-reembolso-de-faturas-estorno-por-api
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const {
  toCents,
  fromCents,
  refundBound,
  findDuplicateRefund,
} = require("@hay/plugin-sdk/payment-provider");
const { iuguApi, IuguApiError } = require("../lib/client");
const { assertPayerOfInvoice, assertStaffOrOwner, invoiceContactsOf } = require("../lib/customers");
const {
  CURRENCY,
  INVOICE_ID,
  PAYABLE_STATUSES,
  DUPLICABLE_STATUSES,
  normalizeInvoice,
  invoiceLine,
  paidCents,
  refundedCents,
  candidateReferences,
  todayInBrazil,
  addDays,
  normalizeDueDate,
} = require("../lib/invoices");

const MAX_LOOKUPS = 10;
/** How far ahead a second copy's due date may go. */
const MAX_DUE_DAYS = 30;
/** Iugu's refund windows, counted from the payment date. */
const REFUND_WINDOW_DAYS = { pix: 90, card: 180 };
const DAY_MS = 24 * 60 * 60 * 1000;
/** A refund recorded this recently blocks another one on the same invoice. */
const RECENT_REFUND_MS = 10 * 60 * 1000;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const EMAIL = z.string().optional().describe("Email the customer gave you in this conversation.");
const PHONE = z
  .string()
  .optional()
  .describe("Phone the customer gave you in this conversation, any format.");

const brl = (amount) => `R$ ${amount.toFixed(2)}`;

async function getInvoice(invoiceId) {
  return iuguApi("GET", `/v1/invoices/${encodeURIComponent(invoiceId)}`);
}

const https = (url) => (typeof url === "string" && /^https:\/\//i.test(url) ? url : null);

/** The payment details of an unpaid invoice that may be sent to its payer. */
function paymentDetails(invoice) {
  const pixCode =
    typeof invoice.pix?.qrcode_text === "string" ? invoice.pix.qrcode_text.trim() : "";
  return {
    pixCopyPaste: pixCode || null,
    pixQrCodeUrl: pixCode ? https(invoice.pix?.qrcode) : null,
    boletoLine: invoice.bank_slip?.digitable_line || null,
    boletoPdfUrl: https(invoice.bank_slip?.bank_slip_pdf_url),
    paymentUrl: https(invoice.secure_url),
  };
}

/** Agent-facing note for a refund, by method. Never states a legal deadline. */
function refundNote(method) {
  if (method === "card") {
    return (
      "Iugu sent the card refund. When it shows on the customer's statement depends on their " +
      "card issuer: do not promise a date. If it has not shown after the next statements, the " +
      "customer should contact their card issuer."
    );
  }
  if (method === "pix") return "Iugu returned the Pix to the account that paid it.";
  return "Iugu records this invoice as refunded.";
}

/** Whole days between a payment date-time and now, or null when unknown. */
function daysSince(isoDateTime, now = Date.now()) {
  const t = Date.parse(isoDateTime || "");
  return Number.isFinite(t) ? Math.floor((now - t) / DAY_MS) : null;
}

/** One invoice from Iugu's search by order or external id, or null when there is none. */
async function searchInvoice(field, value) {
  try {
    const res = await iuguApi("GET", "/v1/resource_search", {
      query: { query_field: field, value },
    });
    return res?.referenceable_type === "Invoice" && res.resource ? res.resource : null;
  } catch (err) {
    if (err instanceof IuguApiError && [400, 404].includes(err.status)) return null;
    throw err;
  }
}

function registerInvoiceTools(server) {
  server.registerTool(
    "iugu_get_payment",
    {
      description:
        "Get one Iugu invoice (fatura): status (pending, paid, refunded, cancelled, in_dispute…), " +
        "whether it is overdue, how it was paid (pix, boleto, card), amount, due date, refunded " +
        "and refundable amounts. Does not return the Pix code, boleto line or invoice link: use " +
        "iugu_resend_payment for those.",
      inputSchema: { invoice_id: INVOICE_ID },
    },
    async ({ invoice_id }) => {
      try {
        return ok(normalizeInvoice(await getInvoice(invoice_id)));
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "iugu_find_payments",
    {
      description:
        "Find the Iugu invoices behind an order or booking. Pass Iugu invoice ids and/or the " +
        "order id, which is searched as the invoice's order id and external id. found=false " +
        "means Iugu has no invoice for it. To list a customer's invoices, use iugu_find_customer.",
      inputSchema: {
        payment_ids: z
          .array(z.string())
          .max(MAX_LOOKUPS)
          .optional()
          .describe("Iugu invoice ids or references from the order tool."),
        order_id: z
          .string()
          .optional()
          .describe("Order or booking id (searched as the invoice's order id and external id)."),
      },
    },
    async ({ payment_ids, order_id }) => {
      try {
        const { ids, references } = candidateReferences({
          paymentIds: payment_ids,
          orderId: order_id,
        });
        if (!ids.length && !references.length) {
          throw toolError("BAD_INPUT", "Pass payment_ids or order_id from the order.");
        }
        const found = new Map();
        for (const id of ids.slice(0, MAX_LOOKUPS)) {
          try {
            const invoice = await getInvoice(id);
            found.set(String(invoice.id), invoice);
          } catch (err) {
            if (!(err instanceof IuguApiError && err.code === "NOT_FOUND")) throw err;
          }
        }
        for (const ref of references.slice(0, MAX_LOOKUPS)) {
          for (const field of ["order_id", "external_id"]) {
            const invoice = await searchInvoice(field, ref);
            if (invoice) found.set(String(invoice.id), invoice);
          }
        }
        const payments = [...found.values()]
          .map(normalizeInvoice)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return ok({ found: payments.length > 0, payments });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "iugu_resend_payment",
    {
      description:
        "Get what the customer needs to pay an UNPAID Iugu invoice: Pix copy-paste code, boleto " +
        "digitable line and PDF, and the invoice page link. Requires the email or phone the " +
        "customer gave you, which must match the invoice; nothing is returned otherwise. Send " +
        "what is returned as is. found=false means there is nothing valid to send (already " +
        "paid, cancelled, or expired): for an expired invoice the verified customer can get a " +
        "second copy with iugu_duplicate_invoice; otherwise hand off.",
      inputSchema: { invoice_id: INVOICE_ID, email: EMAIL, phone: PHONE },
    },
    async (args, extra) => {
      try {
        const invoice = await getInvoice(args.invoice_id);
        const matchedBy = await assertPayerOfInvoice(invoice, extra, args);
        const p = normalizeInvoice(invoice);
        const base = {
          paymentId: p.paymentId,
          matchedBy,
          status: p.status,
          providerStatus: p.providerStatus,
          amount: p.amount,
          currency: p.currency,
          dueDate: p.dueDate,
        };
        if (!PAYABLE_STATUSES.includes(p.providerStatus)) {
          return ok({
            ...base,
            found: false,
            message:
              p.providerStatus === "expired"
                ? "This invoice expired and can no longer be paid. A second copy with a new due " +
                  "date can be issued with iugu_duplicate_invoice for the verified customer; " +
                  "otherwise hand off."
                : p.status === "paid" ||
                    p.status === "partially_refunded" ||
                    p.status === "refunded"
                  ? "This invoice is already paid."
                  : `This invoice is ${p.status}; it can no longer be paid. Hand off.`,
          });
        }
        const details = paymentDetails(invoice);
        if (!details.pixCopyPaste && !details.boletoLine && !details.paymentUrl) {
          return ok({
            ...base,
            found: false,
            message: "Iugu returned no code or link for this invoice. Hand off.",
          });
        }
        return ok({ ...base, found: true, overdue: p.overdue, ...details });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "iugu_duplicate_invoice",
    {
      description:
        "Issue a second copy (segunda via) of a pending or expired Iugu invoice with a new due " +
        "date, for a customer who lost the boleto or missed the date. Iugu cancels the original " +
        "invoice and creates a new one with the same items, late fees and discounts; the old " +
        `boleto or Pix stops working. The new due date can be at most ${MAX_DUE_DAYS} days ahead. ` +
        "Only for the verified customer of the invoice, or staff. Returns the new invoice's Pix " +
        "code, boleto line and link to send. Expired invoices from a subscription or carnê " +
        "cannot be reissued: hand off.",
      inputSchema: {
        invoice_id: INVOICE_ID,
        due_date: z
          .string()
          .describe('New due date, "2026-12-20" or "20/12/2026". Today or later.'),
      },
    },
    async ({ invoice_id, due_date }, extra) => {
      try {
        const today = todayInBrazil();
        const dueDate = normalizeDueDate(due_date);
        if (!dueDate)
          throw toolError("BAD_INPUT", 'Give the due date as "2026-12-20" or "20/12/2026".');
        if (dueDate < today) {
          throw toolError(
            "BAD_INPUT",
            `The due date ${dueDate} is in the past. Use today (${today}) or later.`,
          );
        }
        const latest = addDays(today, MAX_DUE_DAYS);
        if (dueDate > latest) {
          throw toolError(
            "PRECONDITION",
            `The new due date can be at most ${MAX_DUE_DAYS} days ahead (until ${latest}). For a ` +
              "longer extension, hand off to the team.",
            { details: { reason: "DUE_DATE_TOO_FAR", latest } },
          );
        }

        const invoice = await getInvoice(invoice_id);
        await assertStaffOrOwner(() => invoiceContactsOf(invoice), extra);
        const p = normalizeInvoice(invoice);
        if (!DUPLICABLE_STATUSES.includes(p.providerStatus)) {
          throw toolError(
            "PRECONDITION",
            p.providerStatus === "canceled"
              ? "This invoice is cancelled, so no second copy can be made from it. If a second " +
                  "copy was already issued, find it with iugu_find_customer."
              : `This invoice is ${p.status}; only pending or expired invoices get a second copy.`,
            { details: { reason: "NOT_DUPLICABLE", providerStatus: p.providerStatus } },
          );
        }
        if (
          p.providerStatus === "expired" &&
          (invoice.subscription_id || invoice.payment_booklet_id)
        ) {
          throw toolError(
            "PRECONDITION",
            "Iugu does not reissue expired invoices that came from a subscription or a carnê. " +
              "Hand off so the team charges it another way.",
            { details: { reason: "NOT_DUPLICABLE" } },
          );
        }
        if (dueDate === p.dueDate) {
          throw toolError(
            "BAD_INPUT",
            `The invoice is already due on ${dueDate}. Pick another date.`,
          );
        }

        const created = await iuguApi(
          "POST",
          `/v1/invoices/${encodeURIComponent(invoice_id)}/duplicate`,
          {
            body: {
              due_date: dueDate,
              current_fines_option: true,
              keep_early_payment_discount: true,
            },
          },
        );
        const n = normalizeInvoice(created);
        return ok({
          created: true,
          originalInvoiceId: p.paymentId,
          originalCancelled: true,
          invoice: invoiceLine(n),
          ...paymentDetails(created),
          summary:
            `Issued a second copy of ${brl(n.amount)} due ${n.dueDate}. The previous invoice was ` +
            "cancelled: its boleto or Pix no longer works. Send the new code or link.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "iugu_refund",
    {
      description:
        "Refund a paid Iugu invoice. Card: in full (no amount) or in part, within 180 days of " +
        "payment. Pix: in full only, within 90 days. Boleto payments cannot be refunded through " +
        "Iugu: hand off so the business returns the money by bank transfer. Never more than " +
        "what is still refundable; a repeated call does not refund twice, and no new refund is " +
        "sent within 10 minutes of the last one (RECENT_REFUND). Only for the verified " +
        "customer of the invoice, or staff; a person on the team approves every refund. The " +
        "business needs balance in Iugu for it. On an OUTCOME_UNKNOWN error, call " +
        "iugu_refund_status before retrying.",
      inputSchema: {
        invoice_id: INVOICE_ID,
        amount: z
          .number()
          .positive()
          .optional()
          .describe("Amount to refund in reais (card only). Omit for the full remaining amount."),
        currency: z
          .string()
          .regex(/^[A-Za-z]{3}$/)
          .describe(
            'The invoice\'s currency code, "BRL" for Iugu. The person approving the refund sees ' +
              "the amount in it; a different currency is refused.",
          ),
      },
    },
    async ({ invoice_id, amount, currency }, extra) => {
      try {
        if (currency.toUpperCase() !== CURRENCY) {
          throw toolError(
            "BAD_INPUT",
            `Iugu invoices are in ${CURRENCY}. Pass currency "${CURRENCY}".`,
            {
              details: { reason: "CURRENCY_MISMATCH", currency: CURRENCY },
            },
          );
        }
        const requestedCents = amount === undefined ? null : toCents(amount);
        if (amount !== undefined && !requestedCents) {
          throw toolError("BAD_INPUT", "The refund amount must be a number greater than zero.");
        }

        const invoice = await getInvoice(invoice_id);
        await assertStaffOrOwner(() => invoiceContactsOf(invoice), extra);
        const p = normalizeInvoice(invoice);
        if (p.status === "in_dispute") {
          throw toolError(
            "PRECONDITION",
            "This invoice has a card dispute; it cannot be refunded here. Hand off.",
            {
              details: { reason: "DISPUTE_OPEN" },
            },
          );
        }
        if (p.status === "refunded") {
          throw toolError("PRECONDITION", "This invoice has already been fully refunded.", {
            details: { reason: "ALREADY_REFUNDED" },
          });
        }
        if (p.providerStatus === "externally_paid") {
          throw toolError(
            "PRECONDITION",
            "This invoice was paid outside Iugu, so Iugu cannot refund it. Hand off to the team.",
            { details: { reason: "PAID_OUTSIDE_IUGU" } },
          );
        }
        if (p.providerStatus !== "paid") {
          throw toolError(
            "PRECONDITION",
            `This invoice is ${p.status}, so there is no payment in Iugu to refund. Hand off if the customer was charged.`,
            { details: { reason: "NOT_PAID", providerStatus: p.providerStatus } },
          );
        }
        if (p.method === "boleto") {
          throw toolError(
            "PRECONDITION",
            "Iugu cannot refund a boleto payment. Do not promise a refund here; hand off so the " +
              "business returns the money by bank transfer.",
            { details: { reason: "METHOD_NOT_REFUNDABLE", method: p.method } },
          );
        }
        if (p.method !== "pix" && p.method !== "card") {
          throw toolError(
            "PRECONDITION",
            "Iugu does not say how this invoice was paid, so it cannot be refunded here. Hand off.",
            { details: { reason: "METHOD_UNKNOWN" } },
          );
        }
        const age = daysSince(p.paidAt);
        if (age !== null && age > REFUND_WINDOW_DAYS[p.method]) {
          throw toolError(
            "PRECONDITION",
            `Iugu refunds ${p.method === "pix" ? "Pix" : "card"} payments only within ` +
              `${REFUND_WINDOW_DAYS[p.method]} days of payment, and this one was paid ${age} days ago. Hand off.`,
            { details: { reason: "REFUND_WINDOW_PASSED" } },
          );
        }

        const paid = paidCents(invoice);
        const refundedBefore = refundedCents(invoice);
        const bound = refundBound({
          paidCents: paid,
          refundedCents: refundedBefore,
          requestedCents,
        });
        if (p.method === "pix" && !bound.full) {
          throw toolError(
            "PRECONDITION",
            `Iugu refunds Pix only in full (${brl(fromCents(paid))}). Offer the full amount, or hand off for a partial refund.`,
            { details: { reason: "PARTIAL_NOT_SUPPORTED", refundable: fromCents(paid) } },
          );
        }
        const duplicate = findDuplicateRefund(
          p.refunds.map((r) => ({ ...r, amountCents: toCents(r.amount) })),
          bound.amountCents,
        );
        if (duplicate) {
          return ok({
            paymentId: p.paymentId,
            alreadyRequested: true,
            refund: duplicate,
            note: `A refund of this amount was already made; no second refund was sent. ${refundNote(p.method)}`,
          });
        }
        // Iugu keeps one refunded total per invoice, not one record per refund, so a
        // repeat after two partial refunds no longer equals that total. Any refund
        // recorded in the last few minutes holds another one back.
        const lastRefundAge = Date.now() - Date.parse(invoice.refunded_at_iso || "");
        if (refundedBefore > 0 && Number.isFinite(lastRefundAge) && lastRefundAge <= RECENT_REFUND_MS) {
          throw toolError(
            "PRECONDITION",
            `A refund was recorded on this invoice a few minutes ago (${brl(fromCents(refundedBefore))} ` +
              "refunded so far). No further refund was sent, so the customer is not refunded twice. " +
              "Check iugu_refund_status, and hand off if another refund is really needed.",
            { details: { reason: "RECENT_REFUND", refundedAmount: fromCents(refundedBefore) } },
          );
        }

        const updated = await iuguApi(
          "POST",
          `/v1/invoices/${encodeURIComponent(invoice_id)}/refund`,
          {
            body: bound.full ? {} : { partial_value_refund_cents: bound.amountCents },
          },
        );
        const after = normalizeInvoice({ ...invoice, ...(updated || {}) });
        const refund = after.refunds[0] || {
          refundId: null,
          status: "pending",
          providerStatus: after.providerStatus,
          amount: fromCents(bound.amountCents),
          createdAt: null,
        };
        return ok({
          paymentId: p.paymentId,
          method: p.method,
          currency: p.currency,
          refund: { ...refund, amount: fromCents(bound.amountCents) },
          refundableAfter: fromCents(bound.remainingCents - bound.amountCents),
          note:
            refund.status === "pending"
              ? "Iugu accepted the refund but has not recorded it on the invoice yet. Tell the customer it is being processed; check iugu_refund_status later."
              : refundNote(p.method),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "iugu_refund_status",
    {
      description:
        "Check whether an Iugu invoice was refunded: refunded amount, date and Pix refund id, " +
        "with a note on what to tell the customer.",
      inputSchema: { invoice_id: INVOICE_ID },
    },
    async ({ invoice_id }) => {
      try {
        const p = normalizeInvoice(await getInvoice(invoice_id));
        return ok({
          paymentId: p.paymentId,
          paymentStatus: p.status,
          providerStatus: p.providerStatus,
          method: p.method,
          currency: p.currency,
          refundedAmount: p.refundedAmount,
          refunds: p.refunds.map((r) => ({ ...r, note: refundNote(p.method) })),
          message: p.refunds.length ? undefined : "This invoice has no refunds.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerInvoiceTools };
