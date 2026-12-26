/**
 * Purchase tools — "what happened to my purchase", "send me the boleto again",
 * "I want my money back".
 *
 *   hotmart_find_purchases   GET sales/history by buyer_email, once per status (verified buyer)
 *   hotmart_get_purchase     GET sales/history?transaction= (+ sales/users, subscriptions)
 *   hotmart_send_boleto      GET sales/history → PUT /payments/api/v1/sales/:transaction/billet
 *     @see https://developers.hotmart.com/docs/en/v1/sales/sales-billet/
 *   hotmart_request_refund   GET sales/history → PUT /payments/api/v1/sales/:transaction/refund
 *     @see https://developers.hotmart.com/docs/en/v1/sales/sales-refund/
 *
 * Hotmart refunds the whole transaction (no partial amount) and only while the
 * guarantee is open: at least 7 and up to 60 days after purchase, set by the
 * producer, and reported per purchase as warranty_expire_date. The tool checks
 * that window and the status before calling Hotmart, and translates each
 * refusal Hotmart documents into what to tell the buyer.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { hmApi, HotmartApiError } = require("../lib/client");
const { handle, cleanTransaction, norm } = require("../lib/format");
const { lookupEmail, openPurchase } = require("../lib/access");
const {
  PAID,
  BILLET_TYPES,
  BANK_ONLY_REFUND_METHODS,
  statusesFor,
  shapePurchase,
  purchasesByEmail,
  shapeSubscription,
  subscriptionsWhere,
} = require("../lib/hotmart");

const MAX_LISTED = 15;

const TRANSACTION = z
  .string()
  .describe(
    "Hotmart transaction code of the purchase, e.g. HP17715690036014. It is in the purchase " +
      "confirmation email; hotmart_find_purchases returns it too.",
  );
const SHOPPER_EMAIL = z
  .string()
  .optional()
  .describe(
    `${SHOPPER_EMAIL_HINT} Not needed when the customer is verified; required otherwise ` +
      "(email or phone), and it must match the buyer on the purchase.",
  );
const SHOPPER_PHONE = z.string().optional().describe(SHOPPER_PHONE_HINT);

/** Where the buyer can find payment details Hotmart's API does not expose. */
function paymentHint(p) {
  if (PAID.has(p.status)) return null;
  if (p.paymentType === "PIX" && ["WAITING_PAYMENT", "PROCESSING_TRANSACTION"].includes(p.status)) {
    return (
      "Hotmart's API does not return the Pix code. The buyer finds it in the email Hotmart " +
      "sent when they placed the order; once it expires, they need to buy again from the " +
      "product's payment page."
    );
  }
  if (
    BILLET_TYPES.has(p.paymentType) &&
    ["WAITING_PAYMENT", "PRINTED_BILLET", "EXPIRED", "OVERDUE"].includes(p.status)
  ) {
    return "This is a boleto purchase: hotmart_send_boleto issues a new boleto link for it.";
  }
  return null;
}

/** Agent-facing next step for a purchase, by status. Never promises a date. */
function purchaseNote(p) {
  switch (p.status) {
    case "APPROVED":
      return p.guarantee.open
        ? `Paid. The guarantee is open until ${p.guarantee.endsOn}: a refund can be requested until then.`
        : "Paid. The buyer has access to the product.";
    case "COMPLETE":
      return "Paid, and the guarantee period is over: Hotmart no longer accepts a refund request.";
    case "REFUNDED":
    case "PARTIALLY_REFUNDED":
      return (
        "Refunded. How long the money takes to show depends on the payment method and the " +
        "buyer's bank or card issuer: do not promise a date."
      );
    case "CHARGEBACK":
    case "PROTESTED":
      return "There is an open dispute on this purchase. Do not promise anything: hand off to the team.";
    case "EXPIRED":
      return "The payment was not made in time, so the buyer was not charged and has no access.";
    case "CANCELLED":
    case "NO_FUNDS":
    case "BLOCKED":
      return "The payment did not go through, so the buyer was not charged. They can buy again.";
    case "UNDER_ANALISYS":
    case "PROCESSING_TRANSACTION":
      return "Hotmart is still processing the payment. Access is released when it is approved.";
    default:
      return "Not paid yet. Access is released when Hotmart approves the payment.";
  }
}

function registerPurchaseTools(server) {
  server.tool(
    "hotmart_find_purchases",
    "List the purchases of the customer in this conversation (READ): product, status (paid, " +
      "waiting payment, refunded, chargeback, expired…), amount, payment method, transaction " +
      "code and whether the refund guarantee is still open. Runs only for the verified customer " +
      "(their own email); for an unverified customer use hotmart_get_purchase with the " +
      "transaction code and the email they bought with.",
    {
      email: z
        .string()
        .optional()
        .describe(
          "Leave out: the buyer is the verified customer. If given, it must be their verified " +
            "email (staff in the playground may pass any buyer's email).",
        ),
      status: z
        .string()
        .optional()
        .describe(
          'Only purchases in this state: "paid", "pending", "boleto", "refunded", "chargeback", ' +
            '"expired", "cancelled", "overdue", or a Hotmart status like WAITING_PAYMENT. Omit for all.',
        ),
      product: z
        .string()
        .optional()
        .describe('Part of the product name, e.g. "excel" for "Excel do Zero ao Avançado".'),
    },
    handle(async (args, extra) => {
      const email = lookupEmail(extra, args.email);
      const now = new Date();
      const { items, truncated } = await purchasesByEmail(email, {
        statuses: statusesFor(args.status),
        now,
      });
      let purchases = items.map((i) => shapePurchase(i, now));
      if (args.product) {
        const q = norm(args.product);
        purchases = purchases.filter((p) => norm(p.product).includes(q));
      }
      if (!purchases.length) {
        return {
          found: false,
          email,
          purchases: [],
          summary:
            `No Hotmart purchase${args.status || args.product ? " matching that" : ""} for ${email}. ` +
            "If they bought with another email, ask for the transaction code (HP…) and that email " +
            "and use hotmart_get_purchase.",
        };
      }
      const shown = purchases.slice(0, MAX_LISTED);
      return {
        found: true,
        email,
        purchases: shown,
        more: purchases.length > shown.length || truncated,
        summary:
          `${purchases.length} purchase(s) for ${email}: ` +
          shown
            .slice(0, 5)
            .map((p) => `${p.product} (${p.transaction}) ${p.status.toLowerCase()}`)
            .join("; ") +
          (purchases.length > 5 ? "; …" : "") +
          ".",
      };
    }),
  );

  server.tool(
    "hotmart_get_purchase",
    "Open one Hotmart purchase by its transaction code (READ): status in plain words, product, " +
      "amount, payment method and instalments, dates, the refund guarantee window and, for a " +
      "subscription, its status and next charge. For an unverified customer pass the email (or " +
      "phone) they bought with; nothing is shared unless it matches the buyer.",
    { transaction: TRANSACTION, email: SHOPPER_EMAIL, phone: SHOPPER_PHONE },
    handle(async (args, extra) => {
      const now = new Date();
      const given = { email: args.email, phone: args.phone };
      const item = await openPurchase(extra, cleanTransaction(args.transaction), given, now);
      const transaction = item.purchase.transaction;

      const purchase = shapePurchase(item, now);
      const subscription = purchase.isSubscription
        ? ((await subscriptionsWhere({ transaction })).map(shapeSubscription)[0] ?? null)
        : null;
      return {
        purchase,
        subscription,
        paymentHint: paymentHint(purchase),
        note: purchaseNote(purchase),
        summary:
          `${purchase.product} (${transaction}): ${purchase.statusMeaning}, ${purchase.total ?? "amount unknown"}` +
          (purchase.paymentType ? ` by ${purchase.paymentType.toLowerCase()}` : "") +
          (purchase.orderedOn ? `, ordered ${purchase.orderedOn}` : "") +
          (subscription ? `. Subscription ${subscription.status.toLowerCase()}` : "") +
          ".",
      };
    }),
  );

  server.tool(
    "hotmart_send_boleto",
    "Issue a new boleto (bank payment slip) for an unpaid boleto purchase and return its link, " +
      "for a buyer who lost theirs or let it expire. Only for purchases paid by boleto that are " +
      "not paid yet. For an unverified customer pass the email (or phone) they bought with.",
    { transaction: TRANSACTION, email: SHOPPER_EMAIL, phone: SHOPPER_PHONE },
    handle(async (args, extra) => {
      const given = { email: args.email, phone: args.phone };
      const item = await openPurchase(extra, cleanTransaction(args.transaction), given);
      const transaction = item.purchase.transaction;
      const p = shapePurchase(item);

      if (PAID.has(p.status)) {
        throw toolError(
          "PRECONDITION",
          "This purchase is already paid; there is no boleto to send.",
          {
            details: { reason: "ALREADY_PAID" },
          },
        );
      }
      if (p.paymentType && !BILLET_TYPES.has(p.paymentType)) {
        throw toolError(
          "PRECONDITION",
          `This purchase was not made by boleto (payment: ${p.paymentType}), so there is no boleto ` +
            "to send. To pay another way the buyer needs to buy again from the product's payment page.",
          { details: { reason: "NOT_BOLETO", paymentType: p.paymentType } },
        );
      }
      if (
        ["REFUNDED", "PARTIALLY_REFUNDED", "CHARGEBACK", "PROTESTED", "BLOCKED"].includes(p.status)
      ) {
        throw toolError(
          "PRECONDITION",
          `This purchase is ${p.statusMeaning}; no new boleto can be issued.`,
          {
            details: { reason: "WRONG_STATUS", status: p.status },
          },
        );
      }

      const res = await hmApi(
        "PUT",
        `/payments/api/v1/sales/${encodeURIComponent(transaction)}/billet`,
      );
      if (!res?.billet_url) {
        throw toolError(
          "PROVIDER_REFUSED",
          "Hotmart did not return a boleto link. Hand off to the team.",
        );
      }
      return {
        transaction,
        product: p.product,
        amount: p.total,
        boletoUrl: res.billet_url,
        summary:
          `New boleto for ${p.product} (${p.total ?? "amount on the slip"}): ${res.billet_url}. ` +
          "Access is released once the bank confirms the payment, usually within a few business days.",
      };
    }),
  );

  server.tool(
    "hotmart_request_refund",
    "Refund a Hotmart purchase in full, within its guarantee period (held for approval). " +
      "Checks first that it is paid, not already refunded or disputed, and that the guarantee " +
      "is still open; Hotmart refunds the whole transaction, never part of it. For an unverified " +
      "customer pass the email (or phone) they bought with. On OUTCOME_UNKNOWN, call " +
      "hotmart_get_purchase before trying again.",
    {
      transaction: TRANSACTION,
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
    },
    handle(async (args, extra) => {
      const now = new Date();
      const given = { email: args.email, phone: args.phone };
      const item = await openPurchase(extra, cleanTransaction(args.transaction), given, now);
      // Every call below acts on the matched purchase's own code.
      const transaction = item.purchase.transaction;
      const p = shapePurchase(item, now);

      if (p.status === "REFUNDED" || p.status === "PARTIALLY_REFUNDED") {
        throw toolError("PRECONDITION", `This purchase is already ${p.statusMeaning}.`, {
          details: { reason: "ALREADY_REFUNDED" },
        });
      }
      if (p.status === "CHARGEBACK" || p.status === "PROTESTED") {
        throw toolError(
          "PRECONDITION",
          "This purchase has an open dispute; it cannot be refunded from here. Hand off to the team.",
          { details: { reason: "DISPUTE_OPEN" } },
        );
      }
      if (!PAID.has(p.status)) {
        throw toolError(
          "PRECONDITION",
          `This purchase is ${p.statusMeaning}, so the buyer was not charged and there is nothing ` +
            "to refund. Hand off if they say they were charged.",
          { details: { reason: "NOT_PAID", status: p.status } },
        );
      }
      if (BANK_ONLY_REFUND_METHODS.has(p.paymentMethod)) {
        throw toolError(
          "PRECONDITION",
          "This purchase was paid by direct debit (SEPA/BACS): Hotmart cannot refund it, the " +
            "buyer must ask their bank to reverse the debit.",
          { details: { reason: "BANK_REFUND_ONLY" } },
        );
      }
      if (p.guarantee.endsOn && !p.guarantee.open) {
        throw toolError(
          "PRECONDITION",
          `The guarantee period ended on ${p.guarantee.endsOn}, so Hotmart no longer accepts a ` +
            "refund for this purchase. Tell the buyer, and hand off if they want the producer to " +
            "make an exception.",
          { details: { reason: "GUARANTEE_EXPIRED", guaranteeEndedOn: p.guarantee.endsOn } },
        );
      }

      const base = {
        transaction,
        product: p.product,
        amount: p.total,
        paymentType: p.paymentType,
      };
      try {
        await hmApi("PUT", `/payments/api/v1/sales/${encodeURIComponent(transaction)}/refund`);
      } catch (err) {
        const outcome = refundRefusal(err);
        if (outcome.already) {
          return {
            ...base,
            refundRequested: true,
            alreadyRequested: true,
            summary: `${outcome.message} No second refund was requested.`,
          };
        }
        if (outcome.error) throw outcome.error;
        throw err;
      }
      return {
        ...base,
        refundRequested: true,
        summary:
          `Refund of ${p.total ?? "the full amount"} for ${p.product} (${transaction}) requested ` +
          "from Hotmart. The buyer loses access to the product. When the money shows depends on " +
          "the payment method and their bank or card issuer: do not promise a date.",
      };
    }),
  );
}

/**
 * Hotmart's documented refund refusals → what to tell the buyer.
 * @returns {{ already?: boolean, message?: string, error?: Error }}
 */
function refundRefusal(err) {
  if (!(err instanceof HotmartApiError)) return {};
  const pre = (reason, message) => ({
    error: toolError("PRECONDITION", message, {
      details: { reason, hotmartError: err.hotmartError },
    }),
  });
  switch (err.hotmartError) {
    case "refund_request_already_exists":
      return { already: true, message: "A refund was already requested for this purchase." };
    case "transaction_refunded":
      return { already: true, message: "Hotmart says this purchase is already refunded." };
    case "refund_request_time_exceeded":
    case "expired_confirmation_time":
      return pre(
        "GUARANTEE_EXPIRED",
        "Hotmart refused: the guarantee period for this purchase is over, so it can no longer be " +
          "refunded through Hotmart. Hand off if the buyer wants the producer to make an exception.",
      );
    case "trial_not_refunded":
      return pre(
        "TRIAL",
        "Hotmart refused: this is a free-trial purchase, so there is no charge to refund.",
      );
    case "sepa_direct_debit":
    case "bacs_refund":
      return pre(
        "BANK_REFUND_ONLY",
        "Hotmart refused: this was paid by direct debit, so the buyer must ask their bank to reverse it.",
      );
    case "invalid_status":
      return pre(
        "INVALID_STATUS",
        "Hotmart refused: the purchase is not in a state that can be refunded. Check it with " +
          "hotmart_get_purchase and hand off if needed.",
      );
    case "access_forbidden":
    case "unauthorized_action":
      return {
        error: toolError(
          "SCOPE_MISSING",
          "Hotmart refused: the connected account cannot refund this sale (only the product's " +
            "producer can). Hand off to the team.",
          { details: { hotmartError: err.hotmartError } },
        ),
      };
    case "purchase_not_found":
      return {
        error: toolError(
          "NOT_FOUND",
          "Hotmart could not find this purchase to refund. Check the code.",
        ),
      };
    default:
      return {};
  }
}

module.exports = { registerPurchaseTools, refundRefusal, purchaseNote };
