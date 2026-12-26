/**
 * Buyer-support tools over Kiwify sales.
 *
 *   kiwify_find_sales        a buyer's purchases (verified buyer or staff only)
 *   kiwify_get_sale          one sale: payment, access, refund eligibility (identity-gated)
 *   kiwify_get_subscription  subscription charges + Parcelado plans (verified buyer or staff)
 *   kiwify_refund_sale       full refund of a paid sale (held for approval as `refund`)
 *
 * @see https://docs.kiwify.com.br/api-reference/sales/list.md
 * @see https://docs.kiwify.com.br/api-reference/sales/refund.md
 * @see https://docs.kiwify.com.br/api-reference/scheduled-installments/list.md
 */

const { z } = require("zod");
const { toolError, toolErrorResult, isToolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  assertRecordAccess,
  hasIdentity,
  sameEmail,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { kwApi, KiwifyApiError } = require("../lib/client");
const {
  MAX_DAYS,
  money,
  scanSales,
  loadSale,
  saleIdentity,
  documentMatches,
  buyerPixKey,
  saleMatchesOrder,
  saleMatchesBuyer,
  statusGroup,
  shapeSale,
  refundability,
  chargedAmount,
  newestFirst,
} = require("../lib/sales");
const { getProduct } = require("../lib/products");

const MAX_LISTED = 10;
const MAX_SUBSCRIPTION_PRODUCTS = 5;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const ORDER = z
  .string()
  .describe(
    'The order: the code on the buyer\'s purchase email (e.g. "9dAQA5a") or the sale id ' +
      "from kiwify_find_sales.",
  );
const CPF = z
  .string()
  .optional()
  .describe(
    "CPF or CNPJ the buyer gave you, with or without punctuation (e.g. 123.456.789-09). " +
      "Only narrows: it must match the sale, but the email or phone is what proves the buyer.",
  );
const DAYS = z
  .number()
  .int()
  .min(1)
  .max(MAX_DAYS)
  .optional()
  .describe(
    "How many days back to search (default 90, at most 365). Raise it for older purchases.",
  );

const formatMoney = (amount, currency) =>
  amount === null || amount === undefined
    ? "amount unknown"
    : `${currency || ""} ${amount.toFixed(2)}`.trim();

const day = (iso) => (iso ? String(iso).slice(0, 10) : "unknown date");

function oneLine(s) {
  return `${s.product.name || "Product"} (${s.orderCode || s.saleId}): ${s.statusLabel}, ${
    s.paymentMethodLabel || "unknown method"
  }, ${formatMoney(s.amount, s.currency)}, ${day(s.createdAt)}`;
}

/**
 * Who a buyer lookup searches for. A verified buyer only ever searches their
 * own email/phone (a different email is refused); staff search what they ask.
 */
function buyerKeys(extra, { email, phone, cpf }) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") {
    if (!email && !phone && !cpf) {
      throw toolError("BAD_INPUT", "Pass the buyer's email, phone or CPF/CNPJ.");
    }
    return { identity, keys: { email, phone, document: cpf }, narrowByDocument: false };
  }
  const own = lookupFor(identity, { email, phone });
  return {
    identity,
    keys: { email: own.email, phone: own.phone },
    // A verified buyer's CPF narrows their own sales; it never widens the search.
    narrowByDocument: Boolean(cpf),
  };
}

/**
 * Throws unless this caller may see or change this sale: staff, the verified
 * buyer, or a matching email/phone. A CPF/CNPJ is printed on invoices and
 * receipts, so it never proves who the buyer is on its own: when given it only
 * narrows (a CPF that does not match the sale refuses).
 */
function assertSaleAccess(identity, sale, { email, phone, cpf }) {
  const onRecord = saleIdentity(sale);
  if (ownsRecord(identity, onRecord)) return;
  if (cpf && !documentMatches(sale, cpf)) {
    throw toolError(
      "PRECONDITION",
      "The CPF/CNPJ given does not match this order. Nothing about the order can be shared or " +
        "changed. Ask the buyer for the email used at checkout, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
  assertRecordAccess(identity, onRecord, { email, phone });
}

/**
 * The sale a one-sale tool acts on, once the caller may see it. A shopper who
 * gave nothing to match is refused before Kiwify is asked, and only staff learn
 * that an order does not exist: everyone else gets the answer a sale that does
 * not match them gets.
 */
async function loadSaleFor(identity, order, days, given) {
  // An empty sale matches nobody, so these throw the same refusals a real one would.
  if (identity.trust === "none" && !hasIdentity(given)) {
    assertRecordAccess(identity, saleIdentity({}), given);
  }
  let sale;
  try {
    sale = await loadSale(order, { days });
  } catch (err) {
    if (identity.trust !== "staff" && err.code === "NOT_FOUND") {
      assertSaleAccess(identity, {}, given);
    }
    throw err;
  }
  assertSaleAccess(identity, sale, given);
  return sale;
}

function saleNext(shaped) {
  if (shaped.boletoUrl) return "Send the buyer the boleto link (boletoUrl) to pay.";
  if (shaped.access.hasAccess && shaped.access.loginEmail) {
    return (
      `Access to the product is tied to ${shaped.access.loginEmail}. If the buyer cannot get in, ` +
      "ask them to sign in to the Kiwify members area with that email and to check spam for the access email."
    );
  }
  if (shaped.refund.refundable) return "A refund is possible with kiwify_refund_sale.";
  return undefined;
}

function registerSalesTools(server) {
  server.registerTool(
    "kiwify_find_sales",
    {
      description:
        "Find the buyer's Kiwify purchases (newest first): product, order code, status, payment " +
        "method (Pix, boleto, card), amount, date and whether they should have access. Searches " +
        "the verified buyer's own email/phone; staff can search by email, phone or CPF/CNPJ. " +
        "Covers the last 90 days unless you pass `days` (up to 365).",
      inputSchema: {
        email: z
          .string()
          .optional()
          .describe("Buyer's email (staff, or the verified buyer's own)."),
        phone: z
          .string()
          .optional()
          .describe("Buyer's phone (staff, or the verified buyer's own)."),
        cpf: CPF,
        order: ORDER.optional(),
        product: z
          .string()
          .optional()
          .describe(
            'Only sales of a product whose name contains this (e.g. "curso de fotografia").',
          ),
        days: DAYS,
      },
    },
    async ({ email, phone, cpf, order, product, days }, extra) => {
      try {
        const { keys, narrowByDocument } = buyerKeys(extra, { email, phone, cpf });
        const productQuery = String(product || "")
          .trim()
          .toLowerCase();
        const { sales, truncated, from, to } = await scanSales(
          (s) =>
            saleMatchesBuyer(s, keys) &&
            (!narrowByDocument || documentMatches(s, cpf)) &&
            (!order || saleMatchesOrder(s, order)) &&
            (!productQuery ||
              String(s.product?.name || "")
                .toLowerCase()
                .includes(productQuery)),
          { days },
        );
        const shaped = sales.sort(newestFirst).map((s) => shapeSale(s));
        const listed = shaped.slice(0, MAX_LISTED);
        const searched = `between ${from} and ${to}`;
        return ok({
          found: shaped.length > 0,
          count: shaped.length,
          sales: listed,
          more: shaped.length > MAX_LISTED ? shaped.length - MAX_LISTED : undefined,
          searchedFrom: from,
          searchedTo: to,
          truncated: truncated || undefined,
          summary: shaped.length
            ? `${shaped.length} sale${shaped.length === 1 ? "" : "s"} ${searched}: ` +
              listed.map(oneLine).join("; ") +
              "."
            : `No Kiwify sales for this buyer ${searched}.`,
          next: !shaped.length
            ? "Ask the buyer which email they used at checkout (it can differ from the one in this " +
              "chat), or search further back with a larger `days`."
            : truncated
              ? "The store has many sales; not every period was searched. Narrow with `product` or `days`."
              : undefined,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "kiwify_get_sale",
    {
      description:
        "Open one Kiwify sale by its order code: status, payment method (Pix, boleto with its " +
        "link while unpaid, card brand/last 4 and installments), amount, whether the buyer " +
        "should have access to the product and with which email, Parcelado plan, and whether it " +
        "can be refunded. Unless the conversation is with the verified buyer, pass the email, " +
        "phone the buyer gave you; it must match the sale (a CPF/CNPJ alone is not enough).",
      inputSchema: {
        order: ORDER,
        email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
        phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
        cpf: CPF,
        days: DAYS,
      },
    },
    async ({ order, email, phone, cpf, days }, extra) => {
      try {
        const sale = await loadSaleFor(callerIdentity(extra), order, days, { email, phone, cpf });
        const shaped = shapeSale(sale);
        return ok({
          ...shaped,
          summary: oneLine(shaped) + ".",
          next: saleNext(shaped),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "kiwify_get_subscription",
    {
      description:
        "Check the buyer's subscriptions and Parcelado (installment) plans on Kiwify: for each " +
        "subscription product, the charges (last paid, latest status, refused renewals) and for " +
        "each Parcelado plan its status, installments paid and next charge. Kiwify's API does " +
        "not report cancellations or the next renewal date of a subscription; never state them.",
      inputSchema: {
        email: z
          .string()
          .optional()
          .describe("Buyer's email (staff, or the verified buyer's own)."),
        phone: z
          .string()
          .optional()
          .describe("Buyer's phone (staff, or the verified buyer's own)."),
        cpf: CPF,
        product: z.string().optional().describe("Only this product (part of its name)."),
        days: z
          .number()
          .int()
          .min(1)
          .max(MAX_DAYS)
          .optional()
          .describe("How many days of charges to read (default 365)."),
      },
    },
    async ({ email, phone, cpf, product, days }, extra) => {
      try {
        const { keys, narrowByDocument } = buyerKeys(extra, { email, phone, cpf });
        const productQuery = String(product || "")
          .trim()
          .toLowerCase();
        const { sales, truncated } = await scanSales(
          (s) =>
            saleMatchesBuyer(s, keys) &&
            (!narrowByDocument || documentMatches(s, cpf)) &&
            (!productQuery ||
              String(s.product?.name || "")
                .toLowerCase()
                .includes(productQuery)),
          { days: days || MAX_DAYS },
        );

        const byProduct = new Map();
        for (const sale of sales.sort(newestFirst)) {
          const id = sale.product?.id;
          if (!id) continue;
          if (!byProduct.has(id)) byProduct.set(id, []);
          byProduct.get(id).push(sale);
        }

        const subscriptions = [];
        for (const [productId, charges] of [...byProduct].slice(0, MAX_SUBSCRIPTION_PRODUCTS)) {
          const details = await getProduct(productId);
          if (details?.payment_type !== "recurring") continue;
          subscriptions.push(subscriptionSummary(details, charges));
        }

        const buyerEmail = keys.email || sales.map((s) => s.customer?.email).find(Boolean) || null;
        const { plans, note: plansNote } = await installmentPlans(buyerEmail, productQuery);

        const lines = [
          ...subscriptions.map((s) => `${s.product}: ${s.state.replace(/_/g, " ")}`),
          ...plans.map(
            (p) =>
              `${p.product} (Parcelado): ${p.status}, ${p.installmentsPaid}/${p.installments} paid`,
          ),
        ];
        return ok({
          found: subscriptions.length + plans.length > 0,
          subscriptions,
          installmentPlans: plans,
          installmentPlansNote: plansNote,
          truncated: truncated || undefined,
          summary: lines.length
            ? lines.join("; ") + "."
            : "This buyer has no Kiwify subscription or Parcelado plan in the period searched.",
          note:
            "Subscription state is worked out from the charges: Kiwify's API does not say whether " +
            "a subscription was cancelled or when it renews. For a cancellation, or if the " +
            "buyer disputes this, hand off to the team.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "kiwify_refund_sale",
    {
      description:
        "Refund a paid Kiwify sale in full (Kiwify refunds the whole sale; there are no partial " +
        "refunds). The buyer loses access to the product and Kiwify emails them. Boleto sales " +
        "are refunded by Pix to the buyer's own key: pass as pix_key the CPF/CNPJ, email or " +
        "phone that is on the sale (no random keys, no one else's key; otherwise hand off). " +
        "Unless the conversation is with the verified buyer, pass the email or phone the buyer " +
        "gave you; it must match the sale (a CPF/CNPJ alone is not enough). On an " +
        "OUTCOME_UNKNOWN error, call kiwify_get_sale before retrying.",
      inputSchema: {
        order: ORDER,
        email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
        phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
        cpf: CPF,
        pix_key: z
          .string()
          .optional()
          .describe(
            "Boleto sales only: the Pix key that receives the refund. Must be the buyer's own " +
              "CPF/CNPJ, email or phone on the sale. The person approving the refund sees it.",
          ),
        days: DAYS,
      },
    },
    async ({ order, email, phone, cpf, pix_key, days }, extra) => {
      try {
        let sale = await loadSaleFor(callerIdentity(extra), order, days, { email, phone, cpf });
        // Read the sale fresh by id right before refunding (a search result may be stale).
        sale = await kwApi("GET", `/sales/${encodeURIComponent(sale.id)}`, { scope: "sales" });

        const eligibility = refundability(sale);
        if (!eligibility.refundable) {
          const reasonCode = {
            refunded: "ALREADY_REFUNDED",
            refund_in_progress: "REFUND_IN_PROGRESS",
            chargeback: "CHARGEBACK",
          }[statusGroup(sale)];
          throw toolError(
            "PRECONDITION",
            `This sale cannot be refunded: ${eligibility.reason}.` +
              (statusGroup(sale) === "chargeback" ? " Hand off to the team." : ""),
            { details: { reason: reasonCode || "NOT_PAID", status: sale.status } },
          );
        }
        let destination = null;
        if (eligibility.needsPixKey) {
          if (!String(pix_key || "").trim()) {
            throw toolError(
              "BAD_INPUT",
              "This sale was paid by boleto, so Kiwify refunds it by Pix. Ask the buyer for the " +
                "Pix key registered to the CPF/CNPJ, email or phone they bought with, and pass it " +
                "as pix_key.",
              { details: { field: "pix_key", reason: "PIX_KEY_REQUIRED" } },
            );
          }
          destination = buyerPixKey(sale, pix_key);
          if (!destination) {
            throw toolError(
              "PRECONDITION",
              "That Pix key is not the buyer's CPF/CNPJ, email or phone on this sale, so the " +
                "refund cannot be sent to it from here. Do not refund; hand off to the team.",
              { details: { field: "pix_key", reason: "PIX_KEY_NOT_BUYERS" } },
            );
          }
        }
        const pixKey = destination?.key;

        let res;
        try {
          res = await kwApi("POST", `/sales/${encodeURIComponent(sale.id)}/refund`, {
            scope: "sales_refund",
            body: eligibility.needsPixKey ? { pixKey } : undefined,
          });
        } catch (err) {
          if (err instanceof KiwifyApiError && err.code === "BAD_INPUT") {
            throw toolError(
              "PROVIDER_REFUSED",
              `${err.message}. The refund was not made; hand off to the team.`,
              { details: err.details },
            );
          }
          throw err;
        }
        if (res?.refunded !== true) {
          throw toolError(
            "PROVIDER_REFUSED",
            "Kiwify did not accept the refund. Nothing was refunded; hand off to the team.",
            { details: { response: res } },
          );
        }

        const { amount, currency } = chargedAmount(sale);
        const method = sale.payment_method;
        return ok({
          status: "REFUND_REQUESTED",
          saleId: sale.id,
          orderCode: sale.reference || null,
          product: sale.product?.name || null,
          ...(destination ? { refundPixKeyType: destination.type } : {}),
          amount,
          currency,
          paymentMethod: method,
          summary:
            `Kiwify accepted the refund of ${formatMoney(amount, currency)} for ` +
            `${sale.product?.name || "the purchase"} (order ${sale.reference || sale.id}).`,
          note:
            (method === "credit_card"
              ? "The card issuer decides when it shows on the statement: do not promise a date. "
              : method === "boleto"
                ? `Kiwify sends the money to the buyer's Pix key (their ${destination.type}). `
                : "The money goes back to the account that paid. ") +
            "The buyer loses access to the product and Kiwify emails them. Do not say the money " +
            "has arrived; kiwify_get_sale shows the refund status.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

/** One subscription product's state, worked out from its charges (newest first). */
function subscriptionSummary(product, charges) {
  const latest = charges[0];
  const lastPaid = charges.find((s) => statusGroup(s) === "paid");
  const group = statusGroup(latest);
  const state =
    group === "paid"
      ? "last_charge_paid"
      : group === "refused" || group === "awaiting_payment"
        ? "renewal_not_paid"
        : group === "refunded" || group === "refund_in_progress" || group === "chargeback"
          ? "refunded"
          : "unknown";
  const plans = (product.subscriptions || []).map((p) => ({
    name: p.name || null,
    frequency: p.frequency || null,
    price: money(p.price),
    currency: p.currency || product.currency || null,
  }));
  return {
    product: product.name || latest.product?.name || null,
    productId: product.id,
    state,
    latestCharge: {
      orderCode: latest.reference || null,
      date: latest.created_at || null,
      status: latest.status || null,
      paymentMethod: latest.payment_method || null,
    },
    lastPaidAt: lastPaid ? lastPaid.approved_date || lastPaid.created_at || null : null,
    paidCharges: charges.filter((s) => statusGroup(s) === "paid").length,
    plans: plans.length ? plans : undefined,
  };
}

/**
 * The buyer's Parcelado plans. Kiwify's `customer` filter matches names and
 * emails loosely, so results are kept only when the email is the buyer's.
 */
async function installmentPlans(email, productQuery) {
  if (!email) return { plans: [], note: undefined };
  try {
    const res = await kwApi("GET", "/scheduled-installments", {
      scope: "scheduled_installments",
      query: { customer: email, page_size: 20, page_number: 1 },
    });
    const plans = (Array.isArray(res?.data) ? res.data : [])
      .filter((p) => sameEmail(p.customer?.email, email))
      .filter(
        (p) =>
          !productQuery ||
          String(p.product?.name || "")
            .toLowerCase()
            .includes(productQuery),
      )
      .map((p) => ({
        planId: p.id,
        product: p.product?.name || null,
        status: p.status || null,
        paymentMethod: p.payment_method || null,
        installmentsPaid: p.installments?.paid ?? null,
        installments: p.installments?.total ?? p.installment_quantity ?? null,
        nextChargeDate: p.next_charge_date || null,
        hasAccess: p.customer_access?.has_access ?? null,
      }));
    return { plans, note: undefined };
  } catch (err) {
    if (isToolError(err) && ["SCOPE_MISSING", "AUTH_FAILED", "BAD_INPUT"].includes(err.code)) {
      return {
        plans: [],
        note: "Parcelado plans could not be read (the API key may lack the scheduled_installments permission).",
      };
    }
    throw err;
  }
}

module.exports = { registerSalesTools };
