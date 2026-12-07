/**
 * Customer-side tools: who is this customer in Iugu, what do they owe, what are
 * they subscribed to, and stopping a subscription.
 *
 *   iugu_find_customer          GET /v1/customers?query=<email>, then per customer
 *                               GET /v1/invoices?customer_id=, GET /v1/subscriptions?customer_id=
 *                               (no customer record: GET /v1/invoices?query=<email>)
 *   iugu_get_subscription       GET /v1/subscriptions/{id} (+ /v1/customers/{id} for the gate)
 *   iugu_cancel_subscription    GET /v1/subscriptions/{id}, then
 *                               POST /v1/subscriptions/{id}/suspend   (default: stops billing)
 *                               DELETE /v1/subscriptions/{id}         (remove_permanently)
 *
 * @see https://dev.iugu.com/reference/listar-cliente
 * @see https://dev.iugu.com/reference/listar-faturas
 * @see https://dev.iugu.com/reference/listar-assinaturas
 * @see https://dev.iugu.com/reference/buscar-assinatura
 * @see https://dev.iugu.com/reference/suspender-assinatura
 * @see https://dev.iugu.com/reference/remover-assinatura
 */

const { z } = require("zod");
const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, ownsRecord, sameEmail } = require("@hay/plugin-sdk/identity");
const { iuguApi } = require("../lib/client");
const {
  resolveCustomers,
  subscriptionContactsOf,
  assertStaffOrOwner,
} = require("../lib/customers");
const {
  SUBSCRIPTION_ID,
  PAYABLE_STATUSES,
  normalizeInvoice,
  invoiceLine,
  invoiceContacts,
  summarizeCustomer,
  summarizeSubscription,
} = require("../lib/invoices");

const MAX_INVOICES = 10;
const MAX_SUBSCRIPTIONS = 10;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const brl = (amount) => `R$ ${amount.toFixed(2)}`;
const byNewestDue = (a, b) => String(b.dueDate).localeCompare(String(a.dueDate));
const isOpen = (p) => PAYABLE_STATUSES.includes(p.providerStatus);

/** Open and recent invoices from raw Iugu invoices (drafts are not invoices yet). */
function invoiceOverview(rawInvoices, hasMore) {
  const invoices = rawInvoices
    .filter((i) => String(i.status).toLowerCase() !== "draft")
    .map(normalizeInvoice)
    .sort(byNewestDue);
  const open = invoices.filter(isOpen);
  const openCents = open.reduce((sum, p) => sum + Math.round(p.amount * 100), 0);
  return {
    openInvoices: open.slice(0, MAX_INVOICES).map(invoiceLine),
    openTotal: openCents / 100,
    overdueCount: open.filter((p) => p.overdue).length,
    recentInvoices: invoices
      .filter((p) => !isOpen(p))
      .slice(0, MAX_INVOICES)
      .map(invoiceLine),
    moreInvoices: Boolean(hasMore) || invoices.length > MAX_INVOICES * 2,
  };
}

async function customerOverview(customer) {
  const [invoices, subscriptions] = await Promise.all([
    iuguApi("GET", "/v1/invoices", { query: { customer_id: customer.id, limit: 50 } }),
    iuguApi("GET", "/v1/subscriptions", {
      query: { customer_id: customer.id, limit: MAX_SUBSCRIPTIONS },
    }),
  ]);
  const items = invoices?.items || [];
  return {
    ...summarizeCustomer(customer),
    ...invoiceOverview(items, items.length >= 50),
    subscriptions: (subscriptions?.items || []).map(summarizeSubscription),
  };
}

function overviewSummary(o) {
  return (
    `${o.name || "The customer"} has ${o.openInvoices.length} open invoice(s) totalling ${brl(o.openTotal)}` +
    (o.overdueCount ? `, ${o.overdueCount} overdue` : "") +
    ` and ${o.subscriptions.filter((s) => s.active).length} active subscription(s).`
  );
}

function registerCustomerTools(server) {
  server.registerTool(
    "iugu_find_customer",
    {
      description:
        "Find the customer in Iugu by email and get their billing at a glance: open and overdue " +
        "invoices (faturas) with the total owed, recent paid, cancelled or refunded invoices, " +
        "and subscriptions (assinaturas) with status and plan. Only runs for a verified customer, " +
        "who sees only their own billing, or for staff. A CPF/CNPJ only narrows the result. " +
        "found=false means Iugu has no customer or invoice for that email. Never includes the " +
        "Pix code or boleto: use iugu_resend_payment for those.",
      inputSchema: {
        email: z
          .string()
          .optional()
          .describe("Customer's email. A verified customer is always looked up by their own."),
        cpf_cnpj: z
          .string()
          .optional()
          .describe("CPF or CNPJ to tell apart customers sharing an email, any format."),
      },
    },
    async (args, extra) => {
      try {
        const { customers, found, email } = await resolveCustomers(args, extra);
        if (found) {
          const overviews = await Promise.all(customers.map(customerOverview));
          return ok({
            found: true,
            ambiguous: overviews.length > 1,
            customers: overviews,
            summary:
              overviews.length > 1
                ? `${overviews.length} customers match. Ask which one (e.g. by CPF/CNPJ) before going on.`
                : overviewSummary(overviews[0]),
          });
        }
        // Invoices can be issued to an email with no customer record behind them.
        const identity = callerIdentity(extra);
        const res = await iuguApi("GET", "/v1/invoices", { query: { query: email, limit: 50 } });
        const own = (res?.items || []).filter((i) => {
          const contacts = invoiceContacts(i);
          if (!contacts.emails.some((e) => sameEmail(e, email))) return false;
          return identity.trust === "staff" || ownsRecord(identity, contacts);
        });
        if (!own.length) {
          return ok({
            found: false,
            message:
              "Iugu has no customer or invoice for that email. Ask the customer which email their " +
              "invoices are sent to; it may be a work or finance email.",
          });
        }
        const overview = invoiceOverview(own, false);
        return ok({
          found: true,
          ambiguous: false,
          customers: [],
          invoicesWithoutCustomerRecord: overview,
          summary:
            `No Iugu customer record, but ${overview.openInvoices.length} open invoice(s) totalling ` +
            `${brl(overview.openTotal)} were sent to this email.`,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "iugu_get_subscription",
    {
      description:
        "Get an Iugu subscription (assinatura): active, suspended or inactive, plan, price, " +
        "accepted payment methods, next expiry date and its recent invoices with their status. " +
        "Pass subscription_id from iugu_find_customer. Only the verified customer who owns it " +
        "(or staff) can see it. Read only.",
      inputSchema: { subscription_id: SUBSCRIPTION_ID },
    },
    async ({ subscription_id }, extra) => {
      try {
        const subscription = await iuguApi(
          "GET",
          `/v1/subscriptions/${encodeURIComponent(subscription_id)}`,
        );
        const matchedBy = await assertStaffOrOwner(
          () => subscriptionContactsOf(subscription),
          extra,
        );
        const s = summarizeSubscription(subscription);
        const unpaid = s.recentInvoices.filter((i) => PAYABLE_STATUSES.includes(i.providerStatus));
        return ok({
          ...s,
          matchedBy,
          summary:
            `${s.plan || "Subscription"}: ${s.status}, ${brl(s.value)} per cycle` +
            (s.active && s.expiresAt ? `, next renewal ${s.expiresAt}` : "") +
            (unpaid.length ? `; ${unpaid.length} unpaid invoice(s)` : "") +
            ".",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "iugu_cancel_subscription",
    {
      description:
        "Stop an Iugu subscription so it no longer bills the customer. By default it is " +
        "suspended (Iugu stops generating invoices; the team can reactivate it). With " +
        "remove_permanently=true it is deleted from Iugu and cannot be restored: only when the " +
        "customer clearly asked to cancel for good. Only for the verified customer who owns the " +
        "subscription, or staff; a person on the team approves it first. Invoices already " +
        "issued are not refunded by this: check them with iugu_find_customer. Confirm with " +
        "the customer before calling.",
      inputSchema: {
        subscription_id: SUBSCRIPTION_ID,
        remove_permanently: z
          .boolean()
          .default(false)
          .describe("true deletes the subscription for good instead of suspending it."),
      },
    },
    async ({ subscription_id, remove_permanently }, extra) => {
      try {
        const id = encodeURIComponent(subscription_id);
        const subscription = await iuguApi("GET", `/v1/subscriptions/${id}`);
        await assertStaffOrOwner(() => subscriptionContactsOf(subscription), extra);
        const before = summarizeSubscription(subscription);
        if (!remove_permanently && before.suspended) {
          return ok({
            subscriptionId: before.subscriptionId,
            alreadySuspended: true,
            status: before.status,
            summary: `${before.plan || "The subscription"} is already suspended; nothing was changed.`,
          });
        }
        const after = remove_permanently
          ? await iuguApi("DELETE", `/v1/subscriptions/${id}`)
          : await iuguApi("POST", `/v1/subscriptions/${id}/suspend`);
        const s = summarizeSubscription(after || subscription);
        const stillOpen = s.recentInvoices.filter((i) =>
          PAYABLE_STATUSES.includes(i.providerStatus),
        );
        return ok({
          subscriptionId: s.subscriptionId,
          action: remove_permanently ? "removed" : "suspended",
          status: remove_permanently ? "removed" : s.status,
          plan: s.plan,
          openInvoices: stillOpen,
          summary:
            `${s.plan || "The subscription"} was ${remove_permanently ? "removed from Iugu for good" : "suspended"}; ` +
            "it will not generate new invoices." +
            (stillOpen.length
              ? ` ${stillOpen.length} invoice(s) issued before are still open; tell the customer, or hand off if they should be cancelled.`
              : ""),
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerCustomerTools };
