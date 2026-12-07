/**
 * Customer-side tools: who is this customer in Asaas, what do they owe, what
 * are they subscribed to. Both answer only after the identity check in
 * ../lib/customers.js (staff, the verified customer, or CPF/CNPJ + a matching
 * email or phone).
 *
 *   asaas_find_customer     GET /v3/customers?cpfCnpj|email, then per customer
 *                           GET /v3/payments?customer=, GET /v3/subscriptions?customer=
 *   asaas_get_subscription  GET /v3/subscriptions/{id}, /v3/customers/{id},
 *                           /v3/subscriptions/{id}/payments
 *
 * @see https://docs.asaas.com/reference/list-customers
 * @see https://docs.asaas.com/reference/list-payments
 * @see https://docs.asaas.com/reference/list-subscriptions
 * @see https://docs.asaas.com/reference/list-payments-of-a-subscription
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { asaasApi } = require("../lib/client");
const { resolveCustomers, assertCustomerOfRecord } = require("../lib/customers");
const { normalizePayment, summarizeCustomer, summarizeSubscription } = require("../lib/payments");
const { chargeLine } = require("./payments");

const MAX_CHARGES = 10;
const MAX_SUBSCRIPTIONS = 10;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const LOOKUP = {
  cpf_cnpj: z
    .string()
    .optional()
    .describe("Customer's CPF or CNPJ, any format (e.g. 123.456.789-09 or 12.345.678/0001-90)."),
  email: z
    .string()
    .optional()
    .describe("Email the customer gave you in this conversation."),
  phone: z
    .string()
    .optional()
    .describe("Phone the customer gave you in this conversation, any format."),
};

const byNewestDue = (a, b) => String(b.dueDate).localeCompare(String(a.dueDate));
const isOpen = (p) => p.status === "pending";

async function customerOverview(customer) {
  const [payments, subscriptions] = await Promise.all([
    asaasApi("GET", "/v3/payments", { query: { customer: customer.id, limit: 50 } }),
    asaasApi("GET", "/v3/subscriptions", {
      query: { customer: customer.id, limit: MAX_SUBSCRIPTIONS },
    }),
  ]);
  const charges = (payments?.data || [])
    .filter((p) => !p.deleted)
    .map(normalizePayment)
    .sort(byNewestDue);
  const open = charges.filter(isOpen);
  const openTotal = open.reduce((sum, p) => sum + Math.round(p.amount * 100), 0) / 100;
  return {
    ...summarizeCustomer(customer),
    openCharges: open.slice(0, MAX_CHARGES).map(chargeLine),
    openTotal,
    overdueCount: open.filter((p) => p.overdue).length,
    recentCharges: charges
      .filter((p) => !isOpen(p))
      .slice(0, MAX_CHARGES)
      .map(chargeLine),
    moreCharges: Boolean(payments?.hasMore) || charges.length > MAX_CHARGES * 2,
    subscriptions: (subscriptions?.data || []).filter((s) => !s.deleted).map(summarizeSubscription),
  };
}

function registerCustomerTools(server) {
  server.registerTool(
    "asaas_find_customer",
    {
      description:
        "Find a customer in Asaas by CPF/CNPJ (or by email for a verified customer) and get " +
        "their billing at a glance: open and overdue charges with the total owed, recent paid " +
        "or refunded charges, and subscriptions with status and next due date. Needs the " +
        "CPF/CNPJ plus the email or phone the customer registered with; nothing is shared " +
        "unless they match. found=false means no Asaas customer has that CPF/CNPJ or email.",
      inputSchema: LOOKUP,
    },
    async (args, extra) => {
      try {
        const { customers, found } = await resolveCustomers(args, extra);
        if (!found) {
          return ok({
            found: false,
            message:
              "No Asaas customer has that CPF/CNPJ or email. Ask the customer to check it; they " +
              "may be registered under another document (e.g. the company's CNPJ).",
          });
        }
        const overviews = await Promise.all(customers.map(customerOverview));
        const first = overviews[0];
        return ok({
          found: true,
          ambiguous: overviews.length > 1,
          customers: overviews,
          summary:
            overviews.length > 1
              ? `${overviews.length} customers match. Ask which one before going on.`
              : `${first.name || "The customer"} has ${first.openCharges.length} open charge(s) ` +
                `totalling R$ ${first.openTotal.toFixed(2)}` +
                (first.overdueCount ? `, ${first.overdueCount} overdue` : "") +
                ` and ${first.subscriptions.filter((s) => s.active).length} active subscription(s).`,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "asaas_get_subscription",
    {
      description:
        "Get an Asaas subscription (assinatura): status (active, expired, inactive), value, " +
        "cycle, payment method, next due date, end date, and its latest charges with their " +
        "status. Pass subscription_id from asaas_find_customer, plus the email or phone the " +
        "customer gave you (must match the customer). Read only: it cannot change or cancel " +
        "the subscription.",
      inputSchema: {
        subscription_id: z
          .string()
          .trim()
          .regex(/^sub_[A-Za-z0-9]+$/, 'An Asaas subscription id looks like "sub_VXJBYgP2u0eO"')
          .describe('Asaas subscription id, e.g. "sub_VXJBYgP2u0eO".'),
        email: LOOKUP.email,
        phone: LOOKUP.phone,
      },
    },
    async (args, extra) => {
      try {
        const id = encodeURIComponent(args.subscription_id);
        const subscription = await asaasApi("GET", `/v3/subscriptions/${id}`);
        if (subscription?.deleted) {
          throw toolError("NOT_FOUND", "This subscription was removed in Asaas.", {
            details: { reason: "REMOVED" },
          });
        }
        const { matchedBy } = await assertCustomerOfRecord(subscription.customer, extra, args);
        const payments = await asaasApi("GET", `/v3/subscriptions/${id}/payments`);
        const charges = (payments?.data || [])
          .filter((p) => !p.deleted)
          .map(normalizePayment)
          .sort(byNewestDue);
        const s = summarizeSubscription(subscription);
        const open = charges.filter(isOpen);
        return ok({
          ...s,
          matchedBy,
          openCharges: open.slice(0, MAX_CHARGES).map(chargeLine),
          recentCharges: charges
            .filter((p) => !isOpen(p))
            .slice(0, MAX_CHARGES)
            .map(chargeLine),
          summary:
            `${s.description || "Subscription"}: ${s.active ? "active" : String(s.status).toLowerCase()}, ` +
            `R$ ${s.value.toFixed(2)} ${s.cycle || ""}`.trim() +
            (s.active && s.nextDueDate ? `, next charge due ${s.nextDueDate}` : "") +
            (open.length ? `; ${open.length} unpaid charge(s)` : "") +
            ".",
          note: "To change or cancel this subscription, hand off to the team.",
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerCustomerTools };
