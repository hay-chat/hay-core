/**
 * Eduzz subscriptions (MyEduzz "Assinaturas", also called contracts).
 *
 *   GET /myeduzz/v1/subscriptions/customers/:email  the buyer + all their subscriptions
 *   GET /myeduzz/v1/subscriptions/:id               one subscription
 *   GET /myeduzz/v1/subscriptions/:id/invoices      its invoices (charges)
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-subscriptions-customers-email
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-subscriptions-id
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-subscriptions-id-invoices
 *
 * The subscriber's phone is matched on but never returned.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { eduzzApi } = require("./client");
const { amountOf } = require("./sales");
const { day } = require("./format");

const STATUS = {
  upToDate: { active: true, label: "Active, payments up to date" },
  trial: { active: true, label: "In free trial" },
  free: { active: true, label: "Active (free)" },
  awaitingPayment: { active: true, label: "Active, waiting for the current payment" },
  late: { active: true, label: "Payment late" },
  defaulter: { active: true, label: "Defaulted: payments overdue" },
  suspended: { active: false, label: "Suspended" },
  canceled: { active: false, label: "Cancelled" },
  finished: { active: false, label: "Finished: all charges completed" },
};

/** Statuses a cancellation makes no sense for. */
const ENDED = new Set(["canceled", "finished"]);

const METHOD = { creditcard: "Credit card", bankslip: "Boleto", pix: "Pix" };

const INVOICE_STATUS = {
  paid: "Paid",
  open: "Open, waiting for payment",
  waitingPayment: "Waiting for payment",
  processing: "Payment processing",
  overdue: "Overdue",
  refused: "Payment refused",
  scheduled: "Scheduled",
  recovering: "Unpaid, being recovered",
  canceled: "Cancelled",
  expired: "Expired",
  waitingRefund: "Refund requested",
  refunded: "Refunded",
  negotiated: "Negotiated",
  trial: "Trial",
};

const FREQUENCY = { daily: "day", weekly: "week", monthly: "month", yearly: "year" };

const phoneOf = (client) => {
  const p = client?.phone;
  if (!p || !p.number) return null;
  return `${p.countryCode || ""}${p.areaCode || ""}${p.number}`;
};

/** Emails and phones on a subscription, for the identity gate. */
function subscriptionIdentity(sub) {
  return {
    emails: [sub?.client?.email].filter(Boolean),
    phones: [phoneOf(sub?.client)].filter(Boolean),
  };
}

/** All subscriptions of the buyer with this email ([] when Eduzz knows no such buyer). */
async function subscriptionsOf(email) {
  try {
    const res = await eduzzApi(
      "GET",
      `/myeduzz/v1/subscriptions/customers/${encodeURIComponent(String(email).trim())}`,
      { scope: "myeduzz_subscriptions_read" },
    );
    const subs = Array.isArray(res?.subscriptions) ? res.subscriptions : [];
    // The list carries the buyer once; keep it on each subscription for the gate.
    return subs.map((s) => ({ ...s, client: s.client || { email: res?.email, phone: res?.phone } }));
  } catch (err) {
    if (err?.status === 404) return [];
    throw err;
  }
}

/** "#123456", "contrato 123456" → "123456"; null when no id is in it. */
function cleanSubscriptionId(value) {
  const s = String(value || "").trim();
  if (/^\d+$/.test(s)) return s;
  const match = s.match(/\d{3,}/);
  return match ? match[0] : null;
}

async function loadSubscription(subscriptionId) {
  const id = cleanSubscriptionId(subscriptionId);
  if (!id) {
    throw toolError("BAD_INPUT", "Pass the subscription (contract) number, digits only.", {
      details: { field: "subscription_id" },
    });
  }
  try {
    return await eduzzApi("GET", `/myeduzz/v1/subscriptions/${encodeURIComponent(id)}`, {
      scope: "myeduzz_subscriptions_read",
    });
  } catch (err) {
    if (err?.status === 404) {
      throw toolError(
        "NOT_FOUND",
        `No Eduzz subscription with the number ${id}. Look the buyer's subscriptions up by ` +
          "email with eduzz_get_subscription instead.",
        { details: { field: "subscription_id" } },
      );
    }
    throw err;
  }
}

/** The latest invoices of a subscription, newest first. */
async function recentInvoices(subscriptionId, limit = 3) {
  const res = await eduzzApi(
    "GET",
    `/myeduzz/v1/subscriptions/${encodeURIComponent(subscriptionId)}/invoices`,
    { scope: "myeduzz_subscriptions_read" },
  );
  const rows = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
  return rows
    .sort((a, b) =>
      String(b.dueDate || b.createdAt || "").localeCompare(String(a.dueDate || a.createdAt || "")),
    )
    .slice(0, limit)
    .map((inv) => {
      const { amount, currency } = amountOf(inv.payment?.amount);
      const open = ["open", "waitingPayment", "overdue", "recovering"].includes(inv.status);
      return {
        invoice: inv.id,
        dueDate: inv.dueDate || null,
        status: inv.status || null,
        statusLabel: INVOICE_STATUS[inv.status] || inv.status || null,
        amount,
        currency,
        paymentMethod: METHOD[inv.payment?.method] || inv.payment?.method || null,
        paymentLink: open ? inv.payment?.link || null : undefined,
      };
    });
}

/** A subscription in the fields a support reply needs (no phone). */
function shapeSubscription(sub) {
  const price = amountOf(sub.payment?.price);
  const freq = sub.recurrence?.frequency;
  const interruption = sub.interruption?.createdAt ? sub.interruption : null;
  const status = STATUS[sub.status];
  return {
    subscriptionId: sub.id,
    products: (sub.products || []).map((p) => p.title).filter(Boolean),
    status: sub.status || null,
    statusLabel: status?.label || sub.status || null,
    active: status ? status.active : null,
    price: price.amount,
    currency: price.currency,
    every: freq?.type
      ? `${freq.value && freq.value > 1 ? `${freq.value} ` : ""}${FREQUENCY[freq.type] || freq.type}${freq.value > 1 ? "s" : ""}`
      : null,
    paymentMethod: METHOD[sub.payment?.method] || sub.payment?.method || null,
    startedAt: day(sub.recurrence?.startsAt || sub.createdAt),
    nextChargeOn: !ENDED.has(sub.status) && sub.status !== "suspended" ? day(sub.recurrence?.nextDueDate) : null,
    endsOn: day(sub.recurrence?.finishesAt || sub.recurrence?.finalDueDate) || undefined,
    charges: sub.charges
      ? {
          paid: sub.charges.paid ?? null,
          pending: sub.charges.pending ?? null,
          total: sub.isFinite ? (sub.charges.total ?? null) : undefined,
        }
      : undefined,
    interruption: interruption
      ? {
          type: interruption.type || null,
          on: day(interruption.createdAt),
          accessEndsOn: day(interruption.removeAccessDate),
          reason: interruption.reason || undefined,
        }
      : undefined,
    subscriber: { name: sub.client?.name || null, email: sub.client?.email || null },
  };
}

module.exports = {
  STATUS,
  ENDED,
  subscriptionIdentity,
  subscriptionsOf,
  loadSubscription,
  cleanSubscriptionId,
  recentInvoices,
  shapeSubscription,
};
