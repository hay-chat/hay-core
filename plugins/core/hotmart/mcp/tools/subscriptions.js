/**
 * Subscription tools — "is my subscription active, when is the next charge",
 * "cancel my subscription", "I want to come back".
 *
 *   hotmart_get_subscriptions        GET subscriptions?subscriber_email= (+ recent charges)
 *   hotmart_cancel_subscription      GET subscription → POST /payments/api/v1/subscriptions/:code/cancel
 *     @see https://developers.hotmart.com/docs/en/v1/subscription/cancel-subscription/
 *   hotmart_reactivate_subscription  GET subscription → POST /payments/api/v1/subscriptions/:code/reactivate
 *     @see https://developers.hotmart.com/docs/en/v1/subscription/reactivate-subscription/
 *
 * Reactivation does not switch the subscription back on by itself: Hotmart
 * emails the subscriber a link (valid 3 days) and the subscription stays
 * inactive until they accept it.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { hmApi, HotmartApiError } = require("../lib/client");
const { handle, norm, cleanTransaction, isoDay } = require("../lib/format");
const { lookupEmail, assertAccess } = require("../lib/access");
const {
  CANCELLED_SUBSCRIPTION,
  shapeSubscription,
  subscriptionsWhere,
  recentCharges,
} = require("../lib/hotmart");

const MAX_WITH_CHARGES = 5;

const SUBSCRIBER_CODE = z
  .string()
  .optional()
  .describe("Hotmart subscriber code (e.g. ABC12DEF), from hotmart_get_subscriptions or hotmart_get_purchase.");
const TRANSACTION = z
  .string()
  .optional()
  .describe("Transaction code (HP…) of any payment of the subscription, if the customer has it.");
const PRODUCT = z
  .string()
  .optional()
  .describe("Part of the product name, to pick one when the customer has several subscriptions.");
const SHOPPER_EMAIL = z
  .string()
  .optional()
  .describe(
    `${SHOPPER_EMAIL_HINT} Not needed when the customer is verified; required otherwise ` +
      "(with a subscriber code or transaction code), and it must match the subscriber.",
  );
const SHOPPER_PHONE = z.string().optional().describe(SHOPPER_PHONE_HINT);

/**
 * The one subscription a write acts on: by subscriber code or transaction
 * (checked against the email/phone the shopper gave, or the verified
 * customer), else among the verified customer's own, narrowed by product and
 * by `eligible`. Ambiguity returns the candidates to ask from.
 */
async function pickSubscription(args, extra, { eligible, noneMessage }) {
  const given = { email: args.email, phone: args.phone };
  if (args.subscriber_code || args.transaction) {
    const filter = args.subscriber_code
      ? { subscriber_code: String(args.subscriber_code).trim().toUpperCase() }
      : { transaction: cleanTransaction(args.transaction) };
    const [sub] = await subscriptionsWhere(filter);
    if (!sub) {
      throw toolError(
        "NOT_FOUND",
        "No Hotmart subscription with that code. Check it, or look the subscriptions up with " +
          "hotmart_get_subscriptions.",
        { details: { field: args.subscriber_code ? "subscriber_code" : "transaction" } },
      );
    }
    assertAccess(extra, { emails: [sub.subscriber?.email].filter(Boolean), phones: [] }, given);
    return sub;
  }

  if (callerIdentity(extra).trust === "none") {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. The customer is not verified. Ask for the transaction code (HP…) of a payment " +
        "of the subscription and the email they subscribed with, then call again with both.",
    );
  }
  const email = lookupEmail(extra, args.email);
  let subs = await subscriptionsWhere({ subscriber_email: email });
  if (args.product) {
    const q = norm(args.product);
    subs = subs.filter((s) => norm(s.product?.name).includes(q));
  }
  const candidates = subs.filter(eligible);
  if (candidates.length === 1) return candidates[0];
  if (!candidates.length) {
    throw toolError("NOT_FOUND", noneMessage(email, subs.map(shapeSubscription)), {
      details: { subscriptions: subs.slice(0, 10).map(shapeSubscription) },
    });
  }
  throw toolError(
    "BAD_INPUT",
    `${email} has ${candidates.length} matching subscriptions. Ask which product, then pass its subscriber_code.`,
    { details: { field: "subscriber_code", subscriptions: candidates.slice(0, 10).map(shapeSubscription) } },
  );
}

function registerSubscriptionTools(server) {
  server.tool(
    "hotmart_get_subscriptions",
    "List the subscriptions of the customer in this conversation (READ): product, plan, status " +
      "(active, late, cancelled…), price, next charge date (or, if cancelled, when access ends) " +
      "and the last charges. Runs only for the verified customer; for an unverified customer use " +
      "hotmart_get_purchase with a transaction code and the email they bought with.",
    {
      email: z
        .string()
        .optional()
        .describe(
          "Leave out: the subscriber is the verified customer. If given, it must be their verified " +
            "email (staff in the playground may pass any).",
        ),
      product: PRODUCT,
    },
    handle(async (args, extra) => {
      const email = lookupEmail(extra, args.email);
      let subs = await subscriptionsWhere({ subscriber_email: email });
      if (args.product) {
        const q = norm(args.product);
        subs = subs.filter((s) => norm(s.product?.name).includes(q));
      }
      if (!subs.length) {
        return {
          found: false,
          email,
          subscriptions: [],
          summary: `No Hotmart subscription${args.product ? " for that product" : ""} under ${email}.`,
        };
      }
      const shaped = subs.map(shapeSubscription);
      const withCharges = await Promise.all(
        shaped.slice(0, MAX_WITH_CHARGES).map(async (s) => ({
          ...s,
          recentCharges: s.subscriberCode ? await recentCharges(s.subscriberCode) : [],
        })),
      );
      return {
        found: true,
        email,
        subscriptions: [...withCharges, ...shaped.slice(MAX_WITH_CHARGES)],
        summary: shaped
          .map(
            (s) =>
              `${s.product}: ${s.statusMeaning}` +
              (s.nextChargeOn ? `, next charge ${s.nextChargeOn} (${s.price})` : "") +
              (s.accessEndsOn ? `, access until ${s.accessEndsOn}` : ""),
          )
          .join("; "),
      };
    }),
  );

  server.tool(
    "hotmart_cancel_subscription",
    "Cancel a Hotmart subscription so it is not charged again (held for approval). The " +
      "subscriber keeps access until the end of the period already paid. Does not refund " +
      "anything: for money back within the guarantee use hotmart_request_refund. Picks the " +
      "verified customer's active subscription (pass product if they have several); an " +
      "unverified customer must give a subscriber or transaction code plus their email.",
    {
      subscriber_code: SUBSCRIBER_CODE,
      transaction: TRANSACTION,
      product: PRODUCT,
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
      notify_subscriber: z
        .boolean()
        .optional()
        .describe("Send Hotmart's cancellation email to the subscriber (default true)."),
    },
    handle(async (args, extra) => {
      const sub = await pickSubscription(args, extra, {
        eligible: (s) => !CANCELLED_SUBSCRIPTION.has(s.status),
        noneMessage: (email, all) =>
          all.length
            ? `${email} has no active subscription${args.product ? " for that product" : ""}; ` +
              "it is already cancelled."
            : `No Hotmart subscription under ${email}.`,
      });
      const before = shapeSubscription(sub);
      if (CANCELLED_SUBSCRIPTION.has(sub.status)) {
        throw toolError(
          "PRECONDITION",
          `This subscription is already ${before.statusMeaning}` +
            (before.accessEndsOn ? `; access lasts until ${before.accessEndsOn}` : "") +
            ". Nothing to cancel.",
          { details: { reason: "ALREADY_CANCELLED" } },
        );
      }

      let res;
      try {
        res = await hmApi(
          "POST",
          `/payments/api/v1/subscriptions/${encodeURIComponent(sub.subscriber_code)}/cancel`,
          { body: { send_mail: args.notify_subscriber !== false } },
        );
      } catch (err) {
        if (err instanceof HotmartApiError && err.hotmartError === "it_can_not_cancel_subscription_status") {
          throw toolError(
            "PRECONDITION",
            "Hotmart says this subscription cannot be cancelled in its current state (it may be " +
              "cancelled already). Check it with hotmart_get_subscriptions, or hand off.",
            { details: { reason: "CANNOT_CANCEL" } },
          );
        }
        throw err;
      }
      const accessUntil = isoDay(res?.date_next_charge) ?? before.nextChargeOn;
      return {
        subscriberCode: sub.subscriber_code,
        product: before.product,
        status: res?.status ?? "INACTIVE",
        accessUntil,
        summary:
          `Cancelled the ${before.product} subscription: no further charges.` +
          (accessUntil ? ` Access continues until ${accessUntil}.` : "") +
          " This does not refund past payments.",
      };
    }),
  );

  server.tool(
    "hotmart_reactivate_subscription",
    "Ask Hotmart to reactivate a cancelled subscription (held for approval). Hotmart emails the " +
      "subscriber a link valid for 3 days; it stays inactive until they accept. charge_now=true " +
      "also charges them right away when they accept. Picks the verified customer's cancelled " +
      "subscription (pass product if several); an unverified customer must give a subscriber or " +
      "transaction code plus their email.",
    {
      subscriber_code: SUBSCRIBER_CODE,
      transaction: TRANSACTION,
      product: PRODUCT,
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
      charge_now: z
        .boolean()
        .optional()
        .describe(
          "Charge the subscriber again on reactivation (default false: the billing date stays as before).",
        ),
    },
    handle(async (args, extra) => {
      const sub = await pickSubscription(args, extra, {
        eligible: (s) => CANCELLED_SUBSCRIPTION.has(s.status),
        noneMessage: (email, all) =>
          all.length
            ? `${email} has no cancelled subscription${args.product ? " for that product" : ""} to reactivate.`
            : `No Hotmart subscription under ${email}.`,
      });
      const before = shapeSubscription(sub);
      if (!CANCELLED_SUBSCRIPTION.has(sub.status)) {
        throw toolError(
          "PRECONDITION",
          `This subscription is ${before.statusMeaning}; it does not need reactivating.`,
          { details: { reason: "NOT_CANCELLED", status: sub.status } },
        );
      }
      try {
        await hmApi(
          "POST",
          `/payments/api/v1/subscriptions/${encodeURIComponent(sub.subscriber_code)}/reactivate`,
          { body: { charge: args.charge_now === true } },
        );
      } catch (err) {
        if (err instanceof HotmartApiError && err.hotmartError === "it_can_not_reactivate_subscription") {
          throw toolError(
            "PRECONDITION",
            "Hotmart says this subscription cannot be reactivated. The customer can subscribe " +
              "again from the product's payment page, or hand off.",
            { details: { reason: "CANNOT_REACTIVATE" } },
          );
        }
        throw err;
      }
      return {
        subscriberCode: sub.subscriber_code,
        product: before.product,
        reactivationRequested: true,
        chargeOnAccept: args.charge_now === true,
        summary:
          `Hotmart emailed ${before.subscriber.email ?? "the subscriber"} a link to reactivate the ` +
          `${before.product} subscription. It is valid for 3 days; the subscription stays inactive ` +
          "until they open it and accept.",
      };
    }),
  );
}

module.exports = { registerSubscriptionTools };
