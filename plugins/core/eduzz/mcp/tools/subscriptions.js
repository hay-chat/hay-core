/**
 * Subscription tools: "is my subscription active, when is the next charge",
 * "my card was declined", "cancel my subscription".
 *
 *   eduzz_get_subscription         GET subscriptions/customers/:email (or /:id) + recent invoices
 *   eduzz_send_card_update_email   PUT subscriptions/:id/send-card-change-email
 *     @see https://developers.eduzz.com/reference/api/put-myeduzz-v1-subscriptions-id-send-card-change-email
 *   eduzz_cancel_subscription      POST subscriptions/bulk-cancel { subscriptions: [id], cancelReason }
 *     @see https://developers.eduzz.com/reference/api/post-myeduzz-v1-subscriptions-bulk-cancel
 *
 * Cancellation is asynchronous on Eduzz's side (202 "Aguarde o processo ser
 * finalizado"), so the tool reports it as requested, not done.
 */

const { z } = require("zod");
const { toolError, toolErrorResult, isToolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  verifiedEmail,
  ownsRecord,
  assertRecordAccess,
  sameEmail,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { eduzzApi, EduzzApiError } = require("../lib/client");
const {
  ENDED,
  subscriptionIdentity,
  subscriptionsOf,
  loadSubscription,
  recentInvoices,
  shapeSubscription,
} = require("../lib/subscriptions");
const { ok, fold, formatMoney } = require("../lib/format");

const MAX_WITH_INVOICES = 3;

const SUBSCRIPTION_ID = z
  .string()
  .optional()
  .describe(
    "Eduzz subscription (contract) number, from eduzz_get_subscription or the subscriptionId " +
      "of a purchase. Leave out to pick from the buyer's own subscriptions.",
  );
const PRODUCT = z
  .string()
  .optional()
  .describe("Part of the product name, to pick one when the buyer has several subscriptions.");
const EMAIL = z
  .string()
  .optional()
  .describe(
    `${SHOPPER_EMAIL_HINT} Not needed when the buyer is verified; otherwise pass it with a ` +
      "subscription_id, and it must match the subscriber.",
  );
const PHONE = z.string().optional().describe(SHOPPER_PHONE_HINT);

const productMatches = (sub, query) =>
  !query || (sub.products || []).some((p) => fold(p.title).includes(query));

const label = (sub) =>
  `${(sub.products || []).map((p) => p.title).filter(Boolean).join(" + ") || "Subscription"} (${sub.id})`;

/**
 * The subscriptions a lookup may see: one by number (checked against the
 * email/phone the buyer gave, or the verified buyer), else the verified
 * buyer's own (staff: the email asked), narrowed by product.
 */
async function findSubscriptions(args, extra) {
  const identity = callerIdentity(extra);
  if (args.subscription_id) {
    const sub = await loadSubscription(args.subscription_id);
    const onRecord = subscriptionIdentity(sub);
    if (!ownsRecord(identity, onRecord)) {
      assertRecordAccess(identity, onRecord, { email: args.email, phone: args.phone });
    }
    return { subs: [sub], email: sub.client?.email || null };
  }
  if (identity.trust === "staff" && !args.email) {
    throw toolError("BAD_INPUT", "Pass the subscriber's email or a subscription_id.");
  }
  const email = verifiedEmail(identity, args.email);
  const query = fold(args.product);
  const subs = (await subscriptionsOf(email))
    .filter((s) => sameEmail(s.client?.email, email))
    .filter((s) => productMatches(s, query));
  return { subs, email };
}

const NOT_VERIFIED_WRITE =
  "Only the verified buyer (or the team) can change a subscription from here; an email, phone " +
  "or subscription number typed in the chat is not enough. Do not say it was done: hand off to " +
  "the team, or ask the buyer to sign in so the conversation is verified.";

/**
 * The one subscription a write acts on; ambiguity returns the candidates to ask
 * from. Writes run only for staff or the verified buyer who is the subscriber:
 * what an unverified caller types is never proof enough to change a record.
 */
async function pickSubscription(args, extra, { action }) {
  const identity = callerIdentity(extra);
  if (identity.trust === "none") {
    throw toolError("PRECONDITION", NOT_VERIFIED_WRITE, { details: { reason: "IDENTITY_REQUIRED" } });
  }
  const { subs, email } = await findSubscriptions(args, extra);
  if (identity.trust !== "staff" && !subs.every((s) => ownsRecord(identity, subscriptionIdentity(s)))) {
    throw toolError("PRECONDITION", NOT_VERIFIED_WRITE, { details: { reason: "IDENTITY_MISMATCH" } });
  }
  if (args.subscription_id) {
    const [sub] = subs;
    if (ENDED.has(sub.status)) {
      throw toolError(
        "PRECONDITION",
        `${label(sub)} is already ${sub.status === "finished" ? "finished" : "cancelled"}; ` +
          `there is nothing to ${action}.`,
        { details: { reason: "ALREADY_ENDED", status: sub.status } },
      );
    }
    return sub;
  }
  const open = subs.filter((s) => !ENDED.has(s.status));
  if (!open.length) {
    throw toolError(
      "NOT_FOUND",
      subs.length
        ? `Every Eduzz subscription${args.product ? " for that product" : ""} under ${email} is already cancelled or finished.`
        : `No Eduzz subscription${args.product ? " for that product" : ""} under ${email}. Ask ` +
            "the buyer which email they subscribed with, or for the subscription number.",
      { details: { reason: subs.length ? "ALREADY_ENDED" : "NO_SUBSCRIPTION" } },
    );
  }
  if (open.length > 1) {
    throw toolError(
      "PRECONDITION",
      `The buyer has ${open.length} active subscriptions. Ask which one, then call again with ` +
        "its subscription_id or a product name.",
      {
        details: {
          reason: "AMBIGUOUS",
          matches: open.map((s) => ({ subscriptionId: s.id, products: (s.products || []).map((p) => p.title) })),
        },
      },
    );
  }
  return open[0];
}

function registerSubscriptionTools(server) {
  server.registerTool(
    "eduzz_get_subscription",
    {
      description:
        "Check the buyer's Eduzz subscriptions: status (active, late, defaulted, suspended, " +
        "cancelled…), price and frequency, payment method, next charge date, charges paid, " +
        "when access ends if cancelled, and the latest invoices with the payment link of an " +
        "open one. Runs for the verified buyer's own email (staff can pass any email); an " +
        "unverified buyer must give the subscription number and the email or phone it is under.",
      inputSchema: {
        subscription_id: SUBSCRIPTION_ID,
        email: EMAIL,
        phone: PHONE,
        product: PRODUCT,
      },
    },
    async (args, extra) => {
      try {
        const { subs, email } = await findSubscriptions(args, extra);
        if (!subs.length) {
          return ok({
            found: false,
            subscriptions: [],
            summary: `No Eduzz subscription${args.product ? " for that product" : ""} under ${email}.`,
            next: "Ask the buyer which email they subscribed with (it can differ from the one in this chat).",
          });
        }
        const shaped = await Promise.all(
          subs.map(async (sub, i) => {
            const s = shapeSubscription(sub);
            if (i >= MAX_WITH_INVOICES) return s;
            try {
              return { ...s, recentInvoices: await recentInvoices(sub.id) };
            } catch (err) {
              if (isToolError(err) && ["SCOPE_MISSING", "NOT_FOUND"].includes(err.code)) return s;
              throw err;
            }
          }),
        );
        return ok({
          found: true,
          subscriptions: shaped,
          summary: shaped
            .map(
              (s) =>
                `${s.products.join(" + ") || "Subscription"}: ${s.statusLabel}` +
                (s.price !== null ? `, ${formatMoney(s.price, s.currency)}${s.every ? ` every ${s.every}` : ""}` : "") +
                (s.nextChargeOn ? `, next charge ${s.nextChargeOn}` : "") +
                (s.interruption?.accessEndsOn ? `, access until ${s.interruption.accessEndsOn}` : ""),
            )
            .join("; "),
          next: shaped.some((s) => ["late", "defaulter"].includes(s.status))
            ? "For a declined card, eduzz_send_card_update_email sends the buyer Eduzz's link to " +
              "change it; an open invoice's paymentLink lets them pay by Pix or boleto."
            : undefined,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "eduzz_send_card_update_email",
    {
      description:
        "Send the subscriber Eduzz's email to change the credit card a subscription is charged " +
        "to (for a declined or expired card). Moves no money. Picks the verified buyer's active " +
        "subscription (pass product if they have several). Only for the verified buyer who is the " +
        "subscriber (or staff); an unverified buyer is handed off.",
      inputSchema: {
        subscription_id: SUBSCRIPTION_ID,
        product: PRODUCT,
        email: EMAIL,
        phone: PHONE,
      },
    },
    async (args, extra) => {
      try {
        const sub = await pickSubscription(args, extra, { action: "update" });
        await eduzzApi(
          "PUT",
          `/myeduzz/v1/subscriptions/${encodeURIComponent(sub.id)}/send-card-change-email`,
          { scope: "myeduzz_subscriptions_write" },
        );
        return ok({
          status: "EMAIL_SENT",
          subscriptionId: sub.id,
          summary:
            `Eduzz is emailing ${sub.client?.email || "the subscriber"} a link to change the card ` +
            `for ${label(sub)}.`,
          note:
            "Ask the buyer to check their inbox (and spam) for the Eduzz email and follow the link. " +
            "The next charge uses the new card.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "eduzz_cancel_subscription",
    {
      description:
        "Cancel an Eduzz subscription so it is not charged again (held for approval). Does not " +
        "refund anything; Hay.chat cannot refund Eduzz sales, so a refund request goes to the " +
        "team. Picks the verified buyer's active subscription (pass product if they have " +
        "several). Only for the verified buyer who is the subscriber (or staff); an unverified " +
        "buyer is handed off. On an OUTCOME_UNKNOWN error, call eduzz_get_subscription before " +
        "retrying.",
      inputSchema: {
        subscription_id: SUBSCRIPTION_ID,
        product: PRODUCT,
        email: EMAIL,
        phone: PHONE,
        reason: z
          .string()
          .max(500)
          .optional()
          .describe('Why the buyer is cancelling, in their words (e.g. "não estou usando").'),
      },
    },
    async (args, extra) => {
      try {
        const sub = await pickSubscription(args, extra, { action: "cancel" });
        const reason = String(args.reason || "").trim() || "Solicitado pelo cliente no atendimento";
        try {
          await eduzzApi("POST", "/myeduzz/v1/subscriptions/bulk-cancel", {
            scope: "myeduzz_subscriptions_write",
            body: { subscriptions: [String(sub.id)], cancelReason: reason },
          });
        } catch (err) {
          if (err instanceof EduzzApiError && err.status === 422) {
            throw toolError(
              "PROVIDER_REFUSED",
              `${err.message}. Eduzz says the subscription is already cancelled or was not found; ` +
                "check it with eduzz_get_subscription.",
              { details: err.details },
            );
          }
          throw err;
        }
        const shaped = shapeSubscription(sub);
        return ok({
          status: "CANCELLATION_REQUESTED",
          subscriptionId: sub.id,
          products: shaped.products,
          summary: `Eduzz accepted the cancellation of ${label(sub)}; it will not be charged again.`,
          note:
            "Eduzz finishes the cancellation in the background. Do not promise how long access " +
            "lasts: eduzz_get_subscription shows the access end date once it is processed. " +
            "Nothing was refunded.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerSubscriptionTools };
