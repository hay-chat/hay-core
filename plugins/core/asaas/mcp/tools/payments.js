/**
 * The payment_provider contract tools for Asaas
 * (@hay/plugin-sdk/payment-provider, README.md there), plus creating a charge.
 *
 *   asaas_get_payment     GET  /v3/payments/{id}
 *   asaas_find_payments   GET  /v3/payments/{id}, /v3/payments?externalReference=
 *   asaas_resend_payment  GET  /v3/payments/{id}, /v3/customers/{id},
 *                              /v3/payments/{id}/pixQrCode, /v3/payments/{id}/identificationField
 *                              (identity-gated second copy: Pix code, boleto line, invoice link)
 *   asaas_refund          GET  /v3/payments/{id}, /v3/payments/{id}/refunds (the bound)
 *                         POST /v3/payments/{id}/refund            (Pix, card; bounded)
 *                         POST /v3/payments/{id}/bankSlip/refund   (boleto: full only, the
 *                              customer fills in their bank details on the returned link,
 *                              so it runs only for staff or the verified customer of record)
 *   asaas_refund_status   GET  /v3/payments/{id}, /v3/payments/{id}/refunds
 *   asaas_create_charge   GET  /v3/customers, /v3/payments?externalReference=; POST /v3/payments
 *
 * Asaas has no idempotency header for refunds or charges. Refunds are guarded by
 * the contract's duplicate check plus a reference (derived from
 * refundIdempotencyKey) written into the refund description and looked for
 * before posting; charges by their externalReference. Neither POST is replayed
 * after a timeout or 5xx (OUTCOME_UNKNOWN).
 *
 * @see https://docs.asaas.com/reference/refund-payment
 * @see https://docs.asaas.com/reference/refund-bank-slip
 * @see https://docs.asaas.com/reference/get-qr-code-for-pix-payments
 * @see https://docs.asaas.com/reference/get-digitable-bill-line
 * @see https://docs.asaas.com/reference/create-new-payment
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const {
  toCents,
  fromCents,
  refundBound,
  refundIdempotencyKey,
  findDuplicateRefund,
} = require("@hay/plugin-sdk/payment-provider");
const { asaasApi, AsaasApiError } = require("../lib/client");
const {
  resolveCustomers,
  assertCustomerOfRecord,
  isVerifiedCustomerOfRecord,
} = require("../lib/customers");
const {
  PROVIDER,
  CURRENCY,
  REFUNDABLE_PROVIDER_STATUSES,
  PAYABLE_PROVIDER_STATUSES,
  normalizePayment,
  normalizeRefund,
  refundedCents,
  candidateReferences,
  summarizeCustomer,
  brazilDateTime,
} = require("../lib/payments");

const MAX_LOOKUPS = 10;
/** Charge description shown to the payer: a short label, not a message. */
const DESCRIPTION_MAX = 100;
const TIME_ZONE = "America/Sao_Paulo";

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const PAYMENT_ID = z
  .string()
  .trim()
  .regex(/^pay_[A-Za-z0-9]+$/, 'An Asaas charge id looks like "pay_080225913252"')
  .describe(
    'Asaas charge id, e.g. "pay_080225913252". Get it from asaas_find_customer or ' +
      "asaas_find_payments.",
  );

const EMAIL = z
  .string()
  .optional()
  .describe("Email the customer gave you in this conversation.");
const PHONE = z
  .string()
  .optional()
  .describe("Phone the customer gave you in this conversation, any format.");

async function getPayment(paymentId) {
  return asaasApi("GET", `/v3/payments/${encodeURIComponent(paymentId)}`);
}

/**
 * The charge with its full refund list. The single-charge GET does not
 * reliably carry every refund, so the list comes from /refunds (falling back
 * to the charge's own when that list is empty).
 */
async function getPaymentWithRefunds(paymentId) {
  const [payment, list] = await Promise.all([
    getPayment(paymentId),
    asaasApi("GET", `/v3/payments/${encodeURIComponent(paymentId)}/refunds`),
  ]);
  return { ...payment, refunds: list?.data?.length ? list.data : payment.refunds || [] };
}

/** A 4xx on an optional read (no Pix code on a boleto, …) is "nothing there", not a failure. */
async function optional(promise) {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof AsaasApiError && err.status >= 400 && err.status < 500 && err.status !== 401)
      return null;
    throw err;
  }
}

/** YYYY-MM-DD for today in Brazil. */
function todayInBrazil(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(now);
}

/** "2026-12-20", "20/12/2026" or "20/12" → "2026-12-20"; null when unreadable. */
function normalizeDueDate(input, now = new Date()) {
  const value = String(input || "").trim();
  let m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = value.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/);
  if (!m) return null;
  const year = m[3] || todayInBrazil(now).slice(0, 4);
  return `${year}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/** Agent-facing note for one refund, by status and method. Never states a legal deadline. */
function refundNote(refund, method) {
  if (refund.status === "pending") {
    return (
      "Asaas registered the refund and it is still being processed. Tell the customer it is " +
      "being processed; do not say the money has arrived."
    );
  }
  if (refund.status === "failed") {
    return "Asaas cancelled this refund; no money was returned by it. Hand off to the team.";
  }
  if (method === "card") {
    return (
      `Asaas completed the card refund on ${refund.effectiveAt || refund.createdAt || "the date shown"}. ` +
      "When it shows on the statement depends on the customer's card issuer: do not promise a date."
    );
  }
  return "Asaas completed the refund to the payer's account.";
}

/** Short charge line for lists. */
function chargeLine(p) {
  return {
    paymentId: p.paymentId,
    status: p.status,
    providerStatus: p.providerStatus,
    method: p.method,
    amount: p.amount,
    currency: p.currency,
    dueDate: p.dueDate,
    overdue: p.overdue,
    paidAt: p.paidAt,
    refundedAmount: p.refundedAmount,
    description: p.description,
    subscriptionId: p.subscriptionId,
  };
}

const BILLING_TYPES = { pix: "PIX", boleto: "BOLETO", card: "CREDIT_CARD", any: "UNDEFINED" };

function registerPaymentTools(server) {
  server.registerTool(
    "asaas_get_payment",
    {
      description:
        "Get one Asaas charge (cobrança): status (pending, paid, refunded, in_dispute…), " +
        "whether it is overdue, method (pix, boleto, card), amount, due date, refunded and " +
        "refundable amounts, and refunds. Does not return the Pix code, boleto line or invoice " +
        "link: use asaas_resend_payment for those.",
      inputSchema: { payment_id: PAYMENT_ID },
    },
    async ({ payment_id }) => {
      try {
        return ok(normalizePayment(await getPayment(payment_id)));
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "asaas_find_payments",
    {
      description:
        "Find the Asaas charges behind an order or booking. Pass Asaas charge ids (pay_…) and/or " +
        "the order id, which is searched as the charge's external reference. found=false means " +
        "Asaas has no charge for it. To list a customer's charges, use asaas_find_customer.",
      inputSchema: {
        payment_ids: z
          .array(z.string())
          .max(MAX_LOOKUPS)
          .optional()
          .describe("Asaas charge ids or references from the order tool."),
        order_id: z
          .string()
          .optional()
          .describe("Order or booking id (searched as the charge's external reference)."),
      },
    },
    async ({ payment_ids, order_id }) => {
      try {
        const { ids, externalReferences } = candidateReferences({
          paymentIds: payment_ids,
          orderId: order_id,
        });
        if (!ids.length && !externalReferences.length) {
          throw toolError("BAD_INPUT", "Pass payment_ids or order_id from the order.");
        }
        const found = new Map();
        for (const id of ids.slice(0, MAX_LOOKUPS)) {
          try {
            const p = await getPayment(id);
            found.set(String(p.id), p);
          } catch (err) {
            if (!(err instanceof AsaasApiError && [400, 404].includes(err.status))) throw err;
          }
        }
        for (const ref of externalReferences.slice(0, MAX_LOOKUPS)) {
          const res = await asaasApi("GET", "/v3/payments", {
            query: { externalReference: ref, limit: 10 },
          });
          for (const p of res?.data || []) found.set(String(p.id), p);
        }
        const payments = [...found.values()]
          .map(normalizePayment)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return ok({ found: payments.length > 0, payments });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "asaas_resend_payment",
    {
      description:
        "Get the second copy (segunda via) of an UNPAID Asaas charge so the customer can pay: " +
        "Pix copy-paste code, boleto digitable line and PDF, and the invoice page link. " +
        "Requires the email or phone the customer gave you, which must match the Asaas " +
        "customer; nothing is returned otherwise. Send what is returned as is. found=false " +
        "means there is nothing valid to send (already paid, removed, or an overdue boleto " +
        "that can no longer be paid): hand off so the business can issue a new due date.",
      inputSchema: { payment_id: PAYMENT_ID, email: EMAIL, phone: PHONE },
    },
    async (args, extra) => {
      try {
        const payment = await getPayment(args.payment_id);
        const { matchedBy } = await assertCustomerOfRecord(payment.customer, extra, args);
        const p = normalizePayment(payment);
        const base = {
          paymentId: p.paymentId,
          matchedBy,
          status: p.status,
          providerStatus: p.providerStatus,
          amount: p.amount,
          currency: p.currency,
          dueDate: p.dueDate,
        };
        if (payment.deleted || !PAYABLE_PROVIDER_STATUSES.includes(payment.status)) {
          return ok({
            ...base,
            found: false,
            message:
              p.status === "paid" || p.status === "partially_refunded"
                ? "This charge is already paid."
                : `This charge is ${payment.deleted ? "removed" : p.status}; it can no longer be paid.`,
          });
        }
        const method = String(payment.billingType || "").toUpperCase();
        if (
          payment.status === "OVERDUE" &&
          method === "BOLETO" &&
          payment.canBePaidAfterDueDate === false
        ) {
          return ok({
            ...base,
            found: false,
            overdue: true,
            message:
              "This boleto is overdue and the bank no longer accepts it. Hand off so the " +
              "business can issue a new due date.",
          });
        }
        const id = encodeURIComponent(args.payment_id);
        const [pix, line] = await Promise.all([
          method === "PIX" || method === "UNDEFINED"
            ? optional(asaasApi("GET", `/v3/payments/${id}/pixQrCode`))
            : null,
          method === "BOLETO" || method === "UNDEFINED"
            ? optional(asaasApi("GET", `/v3/payments/${id}/identificationField`))
            : null,
        ]);
        const pixExpires = Date.parse(brazilDateTime(pix?.expirationDate) || "");
        const pixValid =
          typeof pix?.payload === "string" &&
          pix.payload.trim() &&
          !(Number.isFinite(pixExpires) && pixExpires <= Date.now());
        const https = (url) => (typeof url === "string" && /^https:\/\//i.test(url) ? url : null);
        const out = {
          pixCopyPaste: pixValid ? pix.payload.trim() : null,
          pixExpiresAt: pixValid ? brazilDateTime(pix.expirationDate) : null,
          boletoLine: line?.identificationField || null,
          boletoPdfUrl: method === "BOLETO" || method === "UNDEFINED" ? https(payment.bankSlipUrl) : null,
          paymentUrl: https(payment.invoiceUrl),
        };
        if (!out.pixCopyPaste && !out.boletoLine && !out.paymentUrl) {
          return ok({
            ...base,
            found: false,
            message: "Asaas returned no code or link for this charge. Hand off.",
          });
        }
        return ok({ ...base, found: true, method: p.method, overdue: p.overdue, ...out });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "asaas_refund",
    {
      description:
        "Refund a paid Asaas charge, in full (no amount) or in part. Never more than what is " +
        "still refundable; a repeated call does not refund twice. Pix and card refunds are " +
        "sent at once; a Pix refund often stays pending until the bank confirms, so tell the " +
        "customer it is being processed, not that the money arrived. A boleto can only be " +
        "refunded in full and only for the verified customer of the charge (or staff): they " +
        "get a link to fill in their bank details; for anyone else it is refused, hand off. " +
        "Asaas fees " +
        "are not returned to the business. On an OUTCOME_UNKNOWN error, call " +
        "asaas_refund_status before retrying.",
      inputSchema: {
        payment_id: PAYMENT_ID,
        amount: z
          .number()
          .positive()
          .optional()
          .describe("Amount to refund in reais. Omit for the full remaining amount."),
        currency: z
          .string()
          .regex(/^[A-Za-z]{3}$/)
          .describe(
            'The charge\'s currency code, "BRL" for Asaas. The person approving the refund ' +
              "sees the amount in it; a different currency is refused.",
          ),
        reason: z
          .string()
          .max(200)
          .optional()
          .describe('Short reason, saved on the refund in Asaas (e.g. "Cancelled class").'),
      },
    },
    async ({ payment_id, amount, currency, reason }, extra) => {
      try {
        if (currency.toUpperCase() !== CURRENCY) {
          throw toolError("BAD_INPUT", `Asaas charges are in ${CURRENCY}. Pass currency "${CURRENCY}".`, {
            details: { reason: "CURRENCY_MISMATCH", currency: CURRENCY },
          });
        }
        const payment = await getPaymentWithRefunds(payment_id);
        const p = normalizePayment(payment);
        if (p.status === "in_dispute") {
          throw toolError(
            "PRECONDITION",
            "This charge has an open chargeback; it cannot be refunded here. Hand off.",
            { details: { reason: "DISPUTE_OPEN" } },
          );
        }
        if (p.status === "refunded") {
          throw toolError("PRECONDITION", "This charge has already been fully refunded.", {
            details: { reason: "ALREADY_REFUNDED" },
          });
        }
        if (payment.deleted || !REFUNDABLE_PROVIDER_STATUSES.includes(payment.status)) {
          throw toolError(
            "PRECONDITION",
            payment.status === "RECEIVED_IN_CASH" || payment.status === "DUNNING_RECEIVED"
              ? "This charge was received in cash or through debt collection, outside Asaas's " +
                "payment flow, so it cannot be refunded here. Hand off to the team."
              : `This charge is ${p.status}, so there is no money in Asaas to refund. Hand off if ` +
                  "the customer was charged.",
            { details: { reason: "NOT_PAID", providerStatus: payment.status } },
          );
        }
        const requestedCents = amount === undefined ? null : toCents(amount);
        if (amount !== undefined && requestedCents === null) {
          throw toolError("BAD_INPUT", "The refund amount must be a number.");
        }
        const paidCents = toCents(payment.value) || 0;
        const refundedBefore = refundedCents(payment);
        const bound = refundBound({ paidCents, refundedCents: refundedBefore, requestedCents });

        const duplicate = findDuplicateRefund(
          p.refunds.map((r) => ({ ...r, amountCents: toCents(r.amount) })),
          bound.amountCents,
          { now: Date.now() },
        );
        const key = refundIdempotencyKey({
          provider: PROVIDER,
          paymentId: p.paymentId,
          amountCents: bound.amountCents,
          refundedCentsBefore: refundedBefore,
        });
        const reference = `ref ${key.slice(4, 20)}`;
        const sameRequest = (payment.refunds || []).find(
          (r) => String(r.status).toUpperCase() !== "CANCELLED" && String(r.description || "").includes(reference),
        );
        if (duplicate || sameRequest) {
          const refund = duplicate || normalizeRefund(sameRequest);
          return ok({
            paymentId: p.paymentId,
            alreadyRequested: true,
            refund,
            note:
              "A refund of this amount was already requested; no second refund was made. " +
              refundNote(refund, p.method),
          });
        }

        if (p.method === "boleto") {
          if (!bound.full) {
            throw toolError(
              "PRECONDITION",
              "Asaas only refunds a boleto in full. Offer the full amount, or hand off for a " +
                "partial refund.",
              { details: { reason: "PARTIAL_NOT_SUPPORTED", refundable: p.refundableAmount } },
            );
          }
          // Whoever opens the returned link chooses the bank account the money goes to, so it
          // is only started for the verified customer of record (or staff), never for a chat
          // participant who merely typed the payer's email.
          if (!(await isVerifiedCustomerOfRecord(payment.customer, extra))) {
            throw toolError(
              "PRECONDITION",
              "A boleto refund sends the payer a link where they enter the bank account for the " +
                "money, so it can only be started here for the verified customer of this charge. " +
                "Do not start it and do not promise a refund link; hand off to the team so they " +
                "start it in Asaas and send the link to the payer themselves.",
              { details: { reason: "IDENTITY_REQUIRED" } },
            );
          }
          const res = await asaasApi("POST", `/v3/payments/${encodeURIComponent(payment_id)}/bankSlip/refund`, {
            body: {},
          });
          return ok({
            paymentId: p.paymentId,
            method: p.method,
            currency: p.currency,
            refund: { refundId: null, status: "pending", providerStatus: "REQUESTED", amount: fromCents(bound.amountCents) },
            customerActionUrl: res?.requestUrl || null,
            note:
              "The boleto refund has only started. Send the customer this link: they fill in " +
              "their bank details and documents there, and Asaas returns the money after that. " +
              "Do not say the money has been returned.",
          });
        }

        const body = {
          description: reason ? `${reason.trim().slice(0, 150)} (${reference})` : `Refund (${reference})`,
        };
        if (!bound.full) body.value = fromCents(bound.amountCents);
        const updated = await asaasApi("POST", `/v3/payments/${encodeURIComponent(payment_id)}/refund`, {
          body,
        });
        const created = (updated?.refunds || []).find((r) =>
          String(r.description || "").includes(reference),
        );
        const refund = created
          ? normalizeRefund(created)
          : {
              refundId: null,
              status: "pending",
              providerStatus: updated?.status || null,
              amount: fromCents(bound.amountCents),
              createdAt: null,
            };
        return ok({
          paymentId: p.paymentId,
          method: p.method,
          refund,
          currency: p.currency,
          refundableAfter: fromCents(bound.remainingCents - bound.amountCents),
          note: refundNote(refund, p.method),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "asaas_refund_status",
    {
      description:
        "Check the refunds of an Asaas charge: each refund's status (pending, succeeded, " +
        "failed), amount, date and receipt link, with a note on what to tell the customer. " +
        "pending means Asaas or the bank has not finished it yet.",
      inputSchema: { payment_id: PAYMENT_ID },
    },
    async ({ payment_id }) => {
      try {
        const p = normalizePayment(await getPaymentWithRefunds(payment_id));
        return ok({
          paymentId: p.paymentId,
          paymentStatus: p.status,
          providerStatus: p.providerStatus,
          method: p.method,
          currency: p.currency,
          refundedAmount: p.refundedAmount,
          refunds: p.refunds.map((r) => ({ ...r, note: refundNote(r, p.method) })),
          message: p.refunds.length
            ? undefined
            : p.status === "refunded"
              ? "Asaas marks this charge as refunded but lists no refund details yet. Say it is being processed."
              : "This charge has no refunds.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "asaas_create_charge",
    {
      description:
        "Create a new Asaas charge (cobrança) for an existing customer and get its payment " +
        "link: Pix, boleto, card, or let the customer choose. Find the customer by CPF/CNPJ " +
        "(plus the email or phone they registered with). Pass external_reference (your order " +
        "or booking id) so a repeated call returns the same charge instead of a second one. " +
        "Confirm amount, due date and what it is for with the customer first. A person on the " +
        "team approves every new charge before it is created. Then use " +
        "asaas_resend_payment for the Pix code or boleto line.",
      inputSchema: {
        cpf_cnpj: z
          .string()
          .optional()
          .describe("Customer's CPF or CNPJ, any format (e.g. 123.456.789-09)."),
        email: EMAIL,
        phone: PHONE,
        amount: z.number().positive().describe("Amount in reais, e.g. 150 or 89.9."),
        billing_type: z
          .enum(["pix", "boleto", "card", "any"])
          .default("any")
          .describe('How the customer pays. "any" lets them choose on the invoice page.'),
        due_date: z
          .string()
          .optional()
          .describe('Due date, "2026-12-20" or "20/12/2026". Defaults to today (Brazil time).'),
        description: z
          .string()
          .trim()
          .min(1)
          .max(DESCRIPTION_MAX)
          .describe(
            `What the charge is for, shown to the customer, at most ${DESCRIPTION_MAX} characters ` +
              '(e.g. "Aula avulsa 10/12").',
          ),
        external_reference: z
          .string()
          .max(100)
          .optional()
          .describe("Your order or booking id; also prevents a duplicate charge on a retry."),
      },
    },
    async (args, extra) => {
      try {
        const today = todayInBrazil();
        const dueDate = args.due_date ? normalizeDueDate(args.due_date) : today;
        if (!dueDate) {
          throw toolError("BAD_INPUT", 'Give the due date as "2026-12-20" or "20/12/2026".');
        }
        if (dueDate < today) {
          throw toolError("BAD_INPUT", `The due date ${dueDate} is in the past. Use today (${today}) or later.`);
        }
        const valueCents = toCents(args.amount);
        if (!valueCents) throw toolError("BAD_INPUT", "The amount must be greater than zero.");

        const { customers, found } = await resolveCustomers(args, extra);
        if (!found) {
          throw toolError(
            "NOT_FOUND",
            "No Asaas customer has that CPF/CNPJ or email. Check it with the customer, or hand " +
              "off so the business registers them.",
          );
        }
        if (customers.length > 1) {
          return ok({
            created: false,
            ambiguous: true,
            matches: customers.map(summarizeCustomer),
            message: "More than one customer matches. Ask which one, then pass their CPF/CNPJ.",
          });
        }
        const customer = customers[0];
        const externalReference = args.external_reference?.trim() || undefined;

        if (externalReference) {
          const existing = await asaasApi("GET", "/v3/payments", {
            query: { customer: customer.id, externalReference, limit: 10 },
          });
          const same = (existing?.data || []).find(
            (p) => !p.deleted && toCents(p.value) === valueCents,
          );
          if (same) {
            const p = normalizePayment(same);
            return ok({
              created: false,
              alreadyExisted: true,
              payment: chargeLine(p),
              paymentUrl: same.invoiceUrl || null,
              message: `A charge for this reference already exists (${p.status}); no new charge was created.`,
            });
          }
        }

        const created = await asaasApi("POST", "/v3/payments", {
          body: {
            customer: customer.id,
            billingType: BILLING_TYPES[args.billing_type],
            value: fromCents(valueCents),
            dueDate,
            description: args.description.trim(),
            ...(externalReference ? { externalReference } : {}),
          },
        });
        const p = normalizePayment(created);
        return ok({
          created: true,
          payment: chargeLine(p),
          paymentUrl: created.invoiceUrl || null,
          boletoPdfUrl: created.bankSlipUrl || null,
          summary:
            `Created a charge of R$ ${p.amount.toFixed(2)} due ${dueDate} for ${customer.name || "the customer"}. ` +
            "Send the payment link, or call asaas_resend_payment for the Pix code or boleto line.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerPaymentTools, refundNote, normalizeDueDate, todayInBrazil, chargeLine };
