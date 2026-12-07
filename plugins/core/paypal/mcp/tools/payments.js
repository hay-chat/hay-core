/**
 * The payment_provider contract tools for PayPal
 * (@hay/plugin-sdk/payment-provider, README.md there).
 *
 *   paypal_get_payment     GET /v2/payments/captures/{id} (or /v2/checkout/orders/{id}),
 *                          GET /v2/checkout/orders/{order_id}, GET /v1/customer/disputes
 *   paypal_find_payments   the above per id; GET /v1/reporting/transactions for an
 *                          order number or the payer's email
 *   paypal_resend_payment  GET /v2/checkout/orders/{id} or /v2/invoicing/invoices/{id}
 *                          (identity-gated payment link)
 *   paypal_refund          POST /v2/payments/captures/{id}/refund (bounded, PayPal-Request-Id)
 *   paypal_refund_status   GET /v2/payments/refunds/{id} or the order's refunds
 *
 * @see https://developer.paypal.com/docs/api/payments/v2/
 * @see https://developer.paypal.com/docs/api/orders/v2/
 * @see https://developer.paypal.com/docs/api/transaction-search/v1/
 * @see https://developer.paypal.com/docs/api/invoicing/v2/
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  matchIdentity,
  hasIdentity,
  sameEmail,
} = require("@hay/plugin-sdk/identity");
const {
  toCents,
  fromCents,
  refundBound,
  refundIdempotencyKey,
  findDuplicateRefund,
} = require("@hay/plugin-sdk/payment-provider");
const { paypalApi, PayPalApiError } = require("../lib/client");
const {
  PROVIDER,
  normalizeCapture,
  normalizeUncapturedOrder,
  normalizeTransaction,
  normalizeRefund,
  refundsOfCapture,
  captureIdsOf,
  payerIdentity,
  matchesOrderNumber,
  idKind,
} = require("../lib/payments");
const { openDisputesFor } = require("./disputes");

const MAX_LOOKUPS = 10;
const MAX_RESULTS = 10;
/** Transaction Search accepts at most 31 days per request. */
const WINDOW_DAYS = 31;
const DAY_MS = 24 * 60 * 60 * 1000;
/** PayPal currencies without decimals. @see https://developer.paypal.com/api/rest/reference/currency-codes/ */
const ZERO_DECIMAL = new Set(["HUF", "JPY", "TWD"]);

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const PAYMENT_ID = z
  .string()
  .trim()
  .min(1)
  .describe(
    "PayPal transaction id (17 letters/digits, the \"Transaction ID\" on the PayPal receipt, " +
      "e.g. 2GG279541U471931P) or PayPal order id. Get it from paypal_find_payments or from the " +
      "store's order (WooCommerce transactionId, Shopify transactions[].paymentId).",
  );

const isNotFound = (err) => err instanceof PayPalApiError && [400, 404].includes(err.status);
const isForbidden = (err) => err instanceof PayPalApiError && err.status === 403;

/** PayPal amount string for cents in a currency ("12.50", or "1250" for JPY). */
function amountValue(cents, currency) {
  return ZERO_DECIMAL.has(currency) ? String(Math.round(cents / 100)) : (cents / 100).toFixed(2);
}

async function getOrder(orderId) {
  try {
    return await paypalApi("GET", `/v2/checkout/orders/${encodeURIComponent(orderId)}`);
  } catch (err) {
    // Orders older than the Orders v2 API, or created by another app, are not readable.
    if (isNotFound(err) || isForbidden(err)) return null;
    throw err;
  }
}

/**
 * Resolve a capture id or order id to the capture (with its order), or to an
 * uncaptured order. Throws NOT_FOUND when PayPal has neither.
 *
 * @returns {Promise<{ capture: object, order: object | null } | { capture: null, order: object }>}
 */
async function loadPayment(id) {
  const kind = idKind(id);
  if (kind === "invoice") {
    throw toolError(
      "BAD_INPUT",
      `${id} is a PayPal invoice, not a payment. Use paypal_resend_payment to send its payment ` +
        "link, or ask for the transaction id on the PayPal receipt.",
    );
  }
  if (kind === "dispute") {
    throw toolError("BAD_INPUT", `${id} is a PayPal dispute. Use paypal_get_dispute for it.`);
  }
  const clean = String(id).trim().toUpperCase();
  try {
    const capture = await paypalApi("GET", `/v2/payments/captures/${encodeURIComponent(clean)}`);
    const orderId = capture?.supplementary_data?.related_ids?.order_id;
    return { capture, order: orderId ? await getOrder(orderId) : null };
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  const order = await getOrder(clean);
  if (!order) {
    throw toolError(
      "NOT_FOUND",
      `PayPal has no payment or order with id ${clean}. Ask the customer for the Transaction ID ` +
        "on their PayPal receipt email, or search with paypal_find_payments by order number.",
    );
  }
  const captureIds = captureIdsOf(order);
  if (!captureIds.length) return { capture: null, order };
  const latest = captureIds[captureIds.length - 1];
  const capture = await paypalApi("GET", `/v2/payments/captures/${encodeURIComponent(latest)}`);
  return { capture, order };
}

/** Normalised payment for a loaded capture/order, with the open-dispute check when asked. */
async function normalizeLoaded({ capture, order }, { checkDisputes = false } = {}) {
  if (!capture) return { payment: normalizeUncapturedOrder(order), disputes: [] };
  const disputes = checkDisputes ? await openDisputesFor(capture.id) : [];
  return {
    payment: normalizeCapture(capture, { order, openDispute: disputes.length > 0 }),
    disputes,
  };
}

/** Agent-facing note for one refund. Never states a legal deadline. */
function refundNote(refund, method) {
  if (refund.status === "pending") {
    return (
      "PayPal accepted the refund but has not completed it yet (for example while an eCheck " +
      "clears). Tell the customer it is being processed; do not say the money has arrived."
    );
  }
  if (refund.status === "failed") {
    return "PayPal did not complete this refund. Hand off to the team.";
  }
  if (method === "card") {
    return (
      `PayPal completed the refund to the card on ${refund.createdAt || "the date shown"}. When ` +
      "it shows on the statement depends on the customer's card issuer: do not promise a date."
    );
  }
  return (
    "PayPal completed the refund. It goes back to where the customer paid from (PayPal balance, " +
    "bank or card); do not promise when their bank or card shows it."
  );
}

/** ISO date-time with seconds, as Transaction Search wants it. */
const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * Transaction Search rows matching an order number and/or payer email, newest
 * window first, positive (incoming) amounts only.
 *
 * @returns {Promise<{ rows: object[], truncated: boolean }>}
 */
async function searchTransactions({ orderNumber, email, days }) {
  const rows = [];
  let truncated = false;
  const end = Date.now();
  const start = end - days * DAY_MS;
  for (let to = end; to > start && rows.length < MAX_RESULTS; to -= WINDOW_DAYS * DAY_MS) {
    const from = Math.max(start, to - WINDOW_DAYS * DAY_MS);
    const res = await paypalApi("GET", "/v1/reporting/transactions", {
      query: {
        start_date: isoSeconds(from),
        end_date: isoSeconds(to),
        fields: "transaction_info,payer_info",
        page_size: 500,
      },
    });
    if (Number(res?.total_pages) > 1) truncated = true;
    for (const detail of res?.transaction_details || []) {
      const info = detail.transaction_info || {};
      if (!((toCents(info.transaction_amount?.value) ?? -1) > 0)) continue;
      if (email && !sameEmail(detail.payer_info?.email_address, email)) continue;
      if (
        orderNumber &&
        !matchesOrderNumber(info.invoice_id, orderNumber) &&
        !matchesOrderNumber(info.custom_field, orderNumber)
      ) {
        continue;
      }
      rows.push(detail);
    }
  }
  rows.sort((a, b) =>
    String(b.transaction_info?.transaction_initiation_date).localeCompare(
      String(a.transaction_info?.transaction_initiation_date),
    ),
  );
  return { rows: rows.slice(0, MAX_RESULTS), truncated };
}

/** A Transaction Search row as a full payment when the capture API knows it, else lookup-only. */
async function paymentFromRow(detail) {
  const id = detail.transaction_info?.transaction_id;
  try {
    const capture = await paypalApi("GET", `/v2/payments/captures/${encodeURIComponent(id)}`);
    const orderId = capture?.supplementary_data?.related_ids?.order_id;
    return normalizeCapture(capture, { order: orderId ? await getOrder(orderId) : null });
  } catch (err) {
    if (!isNotFound(err)) throw err;
    return normalizeTransaction(detail);
  }
}

/** Approve / pay link of an unpaid order. */
function orderPayLink(order) {
  const link = (order.links || []).find((l) => l.rel === "payer-action" || l.rel === "approve");
  return link && /^https:\/\//i.test(link.href) ? link.href : null;
}

async function resendInvoice(invoiceId, args) {
  let invoice;
  try {
    invoice = await paypalApi("GET", `/v2/invoicing/invoices/${encodeURIComponent(invoiceId)}`);
  } catch (err) {
    if (isNotFound(err)) {
      throw toolError("NOT_FOUND", `PayPal has no invoice ${invoiceId}. Check the invoice number.`);
    }
    throw err;
  }
  const recipients = (invoice.primary_recipients || []).map((r) => r.billing_info || {});
  const onInvoice = {
    emails: recipients.map((b) => b.email_address).filter(Boolean),
    phones: recipients.flatMap((b) => (b.phones || []).map((p) => p.national_number)).filter(Boolean),
  };
  if (!onInvoice.emails.length && !onInvoice.phones.length) {
    throw toolError(
      "PRECONDITION",
      "This invoice has no recipient email or phone, so its link cannot be shared from here. Hand off.",
      { details: { reason: "NO_PAYER_IDENTITY" } },
    );
  }
  const matchedBy = matchIdentity(onInvoice, args);
  if (!matchedBy) {
    throw toolError(
      "PRECONDITION",
      "The email/phone given does not match the recipient of this invoice. Do not share payment " +
        "details; ask the customer to confirm the email the invoice was sent to.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
  const status = String(invoice.status || "").toUpperCase();
  const base = {
    invoiceId: invoice.id,
    invoiceNumber: invoice.detail?.invoice_number || null,
    matchedBy,
    providerStatus: invoice.status || null,
    amount: Number(invoice.amount?.value) || 0,
    dueAmount: invoice.due_amount ? Number(invoice.due_amount.value) : null,
    currency: invoice.amount?.currency_code || invoice.detail?.currency_code || null,
  };
  if (["PAID", "MARKED_AS_PAID", "PAID_EXTERNAL", "PAYMENT_PENDING"].includes(status)) {
    return ok({ ...base, found: false, message: "This invoice is already paid." });
  }
  if (!["SENT", "UNPAID", "PARTIALLY_PAID", "SCHEDULED", "SHARED"].includes(status)) {
    return ok({
      ...base,
      found: false,
      message:
        status === "DRAFT"
          ? "This invoice was never sent. Use paypal_send_invoice to send a new one, or hand off."
          : `This invoice is ${status.toLowerCase()} and can no longer be paid. Hand off, or send a new invoice.`,
    });
  }
  const url = invoice.detail?.metadata?.recipient_view_url;
  if (!url || !/^https:\/\//i.test(url)) {
    return ok({ ...base, found: false, message: "PayPal returned no payment link for this invoice. Hand off." });
  }
  return ok({ ...base, found: true, method: "other", paymentUrl: url, dueDate: invoice.detail?.payment_term?.due_date || null });
}

async function resendOrder(orderId, args) {
  const order = await getOrder(orderId);
  if (!order) {
    // A transaction id of a payment that already went through.
    try {
      await paypalApi("GET", `/v2/payments/captures/${encodeURIComponent(orderId)}`);
      return ok({ paymentId: orderId, found: false, message: "This payment is already paid." });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    throw toolError("NOT_FOUND", `PayPal has no order or invoice ${orderId}.`);
  }
  const onOrder = payerIdentity(order);
  if (!onOrder.emails.length && !onOrder.phones.length) {
    throw toolError(
      "PRECONDITION",
      "PayPal has no payer email or phone on this order (the customer never logged in to pay), " +
        "so its link cannot be shared from here. Use the store's own payment-link tool (it checks " +
        "the order) or hand off.",
      { details: { reason: "NO_PAYER_IDENTITY" } },
    );
  }
  const matchedBy = matchIdentity(onOrder, args);
  if (!matchedBy) {
    throw toolError(
      "PRECONDITION",
      "The email/phone given does not match the payer of this order. Do not share payment " +
        "details; ask the customer to confirm the email of their PayPal account.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
  const p = normalizeUncapturedOrder(order);
  const base = { paymentId: p.paymentId, matchedBy, amount: p.amount, currency: p.currency };
  const status = String(order.status || "").toUpperCase();
  if (captureIdsOf(order).length || ["APPROVED", "COMPLETED"].includes(status)) {
    return ok({
      ...base,
      found: false,
      message:
        "The customer already approved this payment in PayPal; there is nothing left for them to pay.",
    });
  }
  if (status === "VOIDED") {
    return ok({ ...base, found: false, message: "This PayPal order was cancelled; it can no longer be paid." });
  }
  const paymentUrl = orderPayLink(order);
  if (!paymentUrl) {
    return ok({
      ...base,
      found: false,
      message:
        "PayPal returned no payment link for this order (it may have expired). Send the store's " +
        "payment link with its own tool, or hand off.",
    });
  }
  return ok({ ...base, found: true, method: p.method, paymentUrl });
}

function registerPaymentTools(server) {
  server.registerTool(
    "paypal_get_payment",
    {
      description:
        "Get one PayPal payment: status (pending, paid, partially_refunded, refunded, in_dispute, " +
        "failed…), amount, refunded and refundable amounts, dates, refunds and any open dispute. " +
        "Pass the transaction id from the PayPal receipt or a PayPal order id. Does not return a " +
        "payment link: use paypal_resend_payment for that.",
      inputSchema: { payment_id: PAYMENT_ID },
    },
    async ({ payment_id }) => {
      try {
        const { payment, disputes } = await normalizeLoaded(await loadPayment(payment_id), {
          checkDisputes: true,
        });
        return ok({
          ...payment,
          openDisputes: disputes,
          note: payment.refundsKnown
            ? undefined
            : "PayPal says part of this payment was refunded but not how much; check the PayPal dashboard.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "paypal_find_payments",
    {
      description:
        "Find PayPal payments by what the customer or the store order gives you: transaction or " +
        "PayPal order ids (from the receipt or the order tool), the store order number (matched " +
        "against the invoice id the store sent to PayPal), and/or the payer's email. Searching by " +
        "email alone works only for the verified customer's own email. Searches the last 90 " +
        "days by default. New payments can take up to 3 hours to appear in the search. " +
        "found=false means PayPal has no matching payment.",
      inputSchema: {
        payment_ids: z
          .array(z.string())
          .max(MAX_LOOKUPS)
          .optional()
          .describe("PayPal transaction or order ids, e.g. [\"2GG279541U471931P\"]."),
        order_id: z
          .string()
          .optional()
          .describe('Store order number, e.g. "1042" or "#1042" (also matches "WC-1042").'),
        email: z.string().optional().describe("Payer's PayPal email, as the customer gave it."),
        days: z
          .number()
          .int()
          .min(1)
          .max(186)
          .optional()
          .describe("How many days back to search by order number or email (default 90, max 186)."),
      },
    },
    async ({ payment_ids, order_id, email, days }, extra) => {
      try {
        const ids = [...new Set((payment_ids || []).map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
        const orderNumber = String(order_id ?? "").trim().replace(/^#/, "");
        const givenEmail = String(email ?? "").trim();
        if (!ids.length && !orderNumber && !givenEmail) {
          throw toolError("BAD_INPUT", "Pass payment_ids, order_id or the payer's email.");
        }
        // An email alone lists someone's payments: only for staff or that verified customer.
        let searchEmail = givenEmail || null;
        if (givenEmail && !orderNumber && !ids.length) {
          const identity = callerIdentity(extra);
          if (identity.trust === "none") {
            throw toolError(
              "PRECONDITION",
              "The customer is not verified, so payments cannot be listed by email alone. Ask for " +
                "the Transaction ID on their PayPal receipt, or the store order number.",
              { details: { reason: "IDENTITY_REQUIRED" } },
            );
          }
          searchEmail = lookupFor(identity, { email: givenEmail }).email || null;
        }

        const found = new Map();
        for (const id of ids.slice(0, MAX_LOOKUPS)) {
          try {
            const { payment } = await normalizeLoaded(await loadPayment(id));
            found.set(payment.paymentId, payment);
          } catch (err) {
            // Not every id on an order is a PayPal id.
            if (!(err?.code === "NOT_FOUND" || err?.code === "BAD_INPUT")) throw err;
          }
        }

        let truncated = false;
        if (orderNumber || searchEmail) {
          const search = await searchTransactions({
            orderNumber: orderNumber || null,
            email: searchEmail,
            days: days || 90,
          });
          truncated = search.truncated;
          for (const row of search.rows) {
            if (found.has(String(row.transaction_info?.transaction_id))) continue;
            const payment = await paymentFromRow(row);
            found.set(payment.paymentId, payment);
          }
        }

        const payments = [...found.values()]
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .slice(0, MAX_RESULTS);
        return ok({
          found: payments.length > 0,
          payments,
          truncated: truncated || undefined,
          message: payments.length
            ? payments.some((p) => !p.refundsKnown)
              ? "Payments with refundsKnown=false can be looked up but not refunded here (PayPal " +
                "does not list their refunds); hand off for those."
              : undefined
            : "PayPal has no matching payment. A payment from the last 3 hours may not show yet; " +
              "otherwise ask for the Transaction ID on the PayPal receipt.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "paypal_resend_payment",
    {
      description:
        "Get the PayPal payment link of an UNPAID PayPal order or invoice (INV2-…) so the customer " +
        "can pay. Requires the email or phone the customer gave you, which must match the payer " +
        "or invoice recipient; nothing is returned otherwise. Send the link as returned. " +
        "found=false means there is nothing to pay (already paid, cancelled or expired): send a " +
        "new invoice with paypal_send_invoice or the store's own link, or hand off.",
      inputSchema: {
        payment_id: z
          .string()
          .trim()
          .min(1)
          .describe('PayPal order id or invoice id (e.g. "INV2-Z56S-5LLA-Q52L-CPZ5").'),
        email: z.string().optional().describe("Email the customer gave you in this conversation."),
        phone: z.string().optional().describe("Phone the customer gave you in this conversation."),
      },
    },
    async (args) => {
      try {
        if (!hasIdentity(args)) {
          throw toolError(
            "BAD_INPUT",
            "Ask the customer for the email or phone they pay with first; payment details are " +
              "only shared after it matches.",
          );
        }
        const id = args.payment_id.trim().toUpperCase();
        if (idKind(id) === "invoice") return await resendInvoice(id, args);
        return await resendOrder(id, args);
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "paypal_refund",
    {
      description:
        "Refund a paid PayPal payment, in full (no amount) or in part. Never more than what is " +
        "still refundable; a repeated call does not refund twice. Refused while a dispute is " +
        "open (answer the dispute in PayPal instead). On an OUTCOME_UNKNOWN error, call " +
        "paypal_refund_status before retrying.",
      inputSchema: {
        payment_id: PAYMENT_ID,
        amount: z
          .number()
          .positive()
          .optional()
          .describe("Amount to refund in the payment currency. Omit for the full remaining amount."),
        currency: z
          .string()
          .regex(/^[A-Za-z]{3}$/)
          .describe(
            'The payment\'s currency code (e.g. "USD"), as paypal_get_payment shows it. The ' +
              "person approving the refund sees the amount in it; a different currency is refused.",
          ),
        note_to_payer: z
          .string()
          .max(255)
          .optional()
          .describe("Short reason PayPal shows the customer, e.g. \"Item out of stock\"."),
      },
    },
    async ({ payment_id, amount, currency, note_to_payer }) => {
      try {
        const loaded = await loadPayment(payment_id);
        if (!loaded.capture) {
          throw toolError(
            "PRECONDITION",
            "This PayPal order was never paid, so there is no money to refund.",
            { details: { reason: "NOT_PAID" } },
          );
        }
        const { payment: p, disputes } = await normalizeLoaded(loaded, { checkDisputes: true });
        const paymentCurrency = String(p.currency || "").toUpperCase();
        if (paymentCurrency && currency.toUpperCase() !== paymentCurrency) {
          throw toolError(
            "BAD_INPUT",
            `This payment is in ${paymentCurrency}, not ${currency}. Pass currency "${paymentCurrency}".`,
            { details: { reason: "CURRENCY_MISMATCH", currency: paymentCurrency } },
          );
        }
        if (p.status === "in_dispute") {
          throw toolError(
            "PRECONDITION",
            "This payment has an open PayPal dispute or chargeback; refunding here could pay out " +
              "twice. Tell the customer the dispute is being handled and hand off.",
            { details: { reason: "DISPUTE_OPEN", disputeIds: disputes.map((d) => d.disputeId) } },
          );
        }
        if (p.status === "refunded") {
          throw toolError("PRECONDITION", "This payment has already been fully refunded.", {
            details: { reason: "ALREADY_REFUNDED" },
          });
        }
        if (p.status !== "paid" && p.status !== "partially_refunded") {
          throw toolError(
            "PRECONDITION",
            `This payment is ${p.status}, so there is no money to refund yet. Hand off if the ` +
              "customer was charged.",
            { details: { reason: "NOT_PAID", providerStatus: p.providerStatus } },
          );
        }
        if (!p.refundsKnown) {
          throw toolError(
            "PRECONDITION",
            "PayPal does not say how much of this payment was already refunded, so a refund " +
              "cannot be bounded safely here. Hand off to the team to refund in PayPal.",
            { details: { reason: "REFUNDS_UNKNOWN" } },
          );
        }
        const requestedCents = amount === undefined ? null : toCents(amount);
        const paidCents = toCents(p.amount) || 0;
        const refundedBefore = toCents(p.refundedAmount) || 0;
        const bound = refundBound({ paidCents, refundedCents: refundedBefore, requestedCents });

        const duplicate = findDuplicateRefund(
          p.refunds.map((r) => ({ ...r, amountCents: toCents(r.amount) })),
          bound.amountCents,
        );
        if (duplicate) {
          return ok({
            paymentId: p.paymentId,
            alreadyRequested: true,
            refund: duplicate,
            note:
              "A refund of this amount was already requested minutes ago; no second refund was " +
              `made. ${refundNote(duplicate, p.method)}`,
          });
        }

        const requestId = refundIdempotencyKey({
          provider: PROVIDER,
          paymentId: p.paymentId,
          amountCents: bound.amountCents,
          refundedCentsBefore: refundedBefore,
        });
        // Empty body = refund of everything not yet refunded.
        const body = {};
        if (!bound.full) {
          body.amount = { value: amountValue(bound.amountCents, paymentCurrency), currency_code: paymentCurrency };
        }
        if (note_to_payer && note_to_payer.trim()) body.note_to_payer = note_to_payer.trim();

        let created;
        try {
          created = await paypalApi(
            "POST",
            `/v2/payments/captures/${encodeURIComponent(p.paymentId)}/refund`,
            { body, headers: { "PayPal-Request-Id": requestId, Prefer: "return=representation" } },
          );
        } catch (err) {
          throw refundError(err);
        }
        const refund = normalizeRefund(created || {});
        const { amountCents, ...publicRefund } = refund;
        return ok({
          paymentId: p.paymentId,
          method: p.method,
          refund: publicRefund,
          currency: paymentCurrency,
          refundableAfter: fromCents(bound.remainingCents - bound.amountCents),
          summary:
            `Refund of ${paymentCurrency} ${fromCents(bound.amountCents).toFixed(2)} on PayPal ` +
            `payment ${p.paymentId}: ${refund.status}.`,
          note: refundNote(refund, p.method),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "paypal_refund_status",
    {
      description:
        "Check the refunds of a PayPal payment, or one refund by its id: status (pending, " +
        "succeeded, failed), amount and date, with a note on what to tell the customer. pending " +
        "means PayPal has not completed it yet.",
      inputSchema: {
        payment_id: PAYMENT_ID.optional(),
        refund_id: z.string().trim().optional().describe("One PayPal refund id, to check only that refund."),
      },
    },
    async ({ payment_id, refund_id }) => {
      try {
        if (!payment_id && !refund_id) {
          throw toolError("BAD_INPUT", "Pass the payment_id (transaction id) or a refund_id.");
        }
        if (refund_id && !payment_id) {
          let raw;
          try {
            raw = await paypalApi("GET", `/v2/payments/refunds/${encodeURIComponent(refund_id)}`);
          } catch (err) {
            if (isNotFound(err)) throw toolError("NOT_FOUND", `PayPal has no refund ${refund_id}.`);
            throw err;
          }
          const { amountCents, ...r } = normalizeRefund(raw);
          return ok({ refunds: [{ ...r, note: refundNote(r, "other") }] });
        }
        const loaded = await loadPayment(payment_id);
        if (!loaded.capture) {
          return ok({ paymentId: loaded.order.id, refunds: [], message: "This PayPal order was never paid, so it has no refunds." });
        }
        const p = normalizeCapture(loaded.capture, { order: loaded.order });
        let refunds = p.refunds;
        if (refund_id) {
          refunds = refunds.filter((r) => r.refundId === String(refund_id));
          if (!refunds.length) {
            throw toolError("NOT_FOUND", `Refund ${refund_id} is not on payment ${p.paymentId}.`);
          }
        }
        return ok({
          paymentId: p.paymentId,
          paymentStatus: p.status,
          method: p.method,
          currency: p.currency,
          refundedAmount: p.refundedAmount,
          refunds: refunds.map((r) => ({ ...r, note: refundNote(r, p.method) })),
          message: refunds.length
            ? undefined
            : p.refundsKnown
              ? "This payment has no refunds."
              : "PayPal reports refunds on this payment but does not list them here; check the PayPal dashboard.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

/** Refund POST failures in the agent's terms (issues from the payments v2 spec examples). */
function refundError(err) {
  if (!(err instanceof PayPalApiError)) return err;
  const issues = err.issues || [];
  if (issues.includes("REFUND_AMOUNT_EXCEEDED")) {
    return toolError(
      "PRECONDITION",
      "PayPal says this is more than what is left to refund on the payment. Check paypal_get_payment for the refundable amount.",
      { details: { reason: "EXCEEDS_REFUNDABLE" } },
    );
  }
  if (issues.includes("TRANSACTION_DISPUTED")) {
    return toolError(
      "PRECONDITION",
      "PayPal refuses a partial refund while a case is open on this payment. Hand off; the team answers it in the PayPal Resolution Center.",
      { details: { reason: "DISPUTE_OPEN" } },
    );
  }
  if (issues.includes("PREVIOUS_REQUEST_IN_PROGRESS")) {
    return toolError(
      "OUTCOME_UNKNOWN",
      "PayPal is still processing an earlier refund request on this payment. Wait a minute and check paypal_refund_status before anything else.",
    );
  }
  if (err.status === 422) {
    return toolError("PROVIDER_REFUSED", err.message.replace(/^PayPal POST \S+ failed: /, ""), {
      details: { issues },
    });
  }
  return err;
}

module.exports = { registerPaymentTools, refundNote, loadPayment, amountValue };
