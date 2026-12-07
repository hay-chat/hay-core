/**
 * Customer tools.
 *
 *   bigcommerce_find_customer          GET /v3/customers?email:in= | phone:in=  (exact match checked)
 *   bigcommerce_list_customer_orders   GET /v2/orders?email= + GET /v2/orders?customer_id=
 *
 * Docs: https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/customers/v3/get-customers
 *       https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/orders/get-orders
 *
 * Customer data: only the verified customer's own (see @hay/plugin-sdk/identity).
 * Staff (the dashboard playground) may look anyone up. Every returned order is
 * re-checked against the email or account it was looked up by, so a loose
 * filter on BigCommerce's side never leaks someone else's order.
 */

const { z } = require("zod");
const { callerIdentity, lookupFor, sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const { bcListV2, bcListV3 } = require("../lib/client");
const { ok, fail, toolError, when, clean, READ } = require("../lib/format");
const { summarizeOrder } = require("../lib/orders");

const LOOKUP_INPUT = {
  email: z
    .string()
    .optional()
    .describe("Email the customer uses with the store, e.g. ana@example.com."),
  phone: z
    .string()
    .optional()
    .describe("Phone on the customer's account, when they have no email to give."),
};

function summarizeCustomer(c) {
  return {
    customerId: c.id,
    name: [c.first_name, c.last_name].filter(Boolean).join(" ") || null,
    email: clean(c.email),
    phone: clean(c.phone),
    company: clean(c.company),
    createdAt: when(c.date_created),
  };
}

async function findAccount({ email, phone }) {
  if (email) {
    const { items } = await bcListV3("/v3/customers", { "email:in": email.trim(), limit: 5 });
    return items.find((c) => sameEmail(c.email, email)) || null;
  }
  if (phone) {
    const { items } = await bcListV3("/v3/customers", { "phone:in": phone.trim(), limit: 5 });
    const matches = items.filter((c) => samePhone(c.phone, phone));
    if (matches.length > 1) {
      throw toolError(
        "BAD_INPUT",
        "More than one customer account has that phone number. Ask for the email instead.",
      );
    }
    return matches[0] || null;
  }
  return null;
}

/** The orders of an account and/or an email, newest first, deduplicated. */
async function ordersFor({ account, email }, { limit, page }) {
  const query = { sort: "date_created:desc", limit, page };
  const byEmail = email ? bcListV2("/v2/orders", { ...query, email: email.trim() }) : [];
  const byAccount = account ? bcListV2("/v2/orders", { ...query, customer_id: account.id }) : [];
  const [emailOrders, accountOrders] = await Promise.all([byEmail, byAccount]);
  const seen = new Set();
  const mine = [...emailOrders, ...accountOrders].filter((o) => {
    if (seen.has(o.id)) return false;
    seen.add(o.id);
    return (
      (email && sameEmail(o.billing_address?.email, email)) ||
      (account && Number(o.customer_id) === Number(account.id))
    );
  });
  return mine
    .filter((o) => o.is_deleted !== true)
    .sort(
      (a, b) => Date.parse(b.date_created || 0) - Date.parse(a.date_created || 0) || b.id - a.id,
    )
    .slice(0, limit);
}

/** Who to look up for this caller: staff get what they asked, a verified customer only themselves. */
async function resolveSubject(extra, { email, phone }) {
  const identity = callerIdentity(extra);
  const asked = lookupFor(identity, {
    email: clean(email) || undefined,
    phone: clean(phone) || undefined,
  });
  if (!asked.email && !asked.phone) {
    throw toolError("BAD_INPUT", "Provide the customer's email (or phone).");
  }
  const account = await findAccount(asked);
  return { account, email: asked.email || account?.email || null };
}

function registerCustomerTools(server) {
  server.registerTool(
    "bigcommerce_find_customer",
    {
      description:
        "Find the customer's store account by email (exact) or phone, with their 5 most recent " +
        "orders (number, status, payment status, total). Guest checkouts have no account but " +
        "their orders are still listed. found=false when there is neither.",
      inputSchema: LOOKUP_INPUT,
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const subject = await resolveSubject(extra, args);
        const orders = await ordersFor(subject, { limit: 5, page: 1 });
        if (!subject.account && !orders.length) {
          return ok({
            found: false,
            message:
              "No customer account or order found for that email/phone. Ask for the email used " +
              "at checkout, or the order number.",
          });
        }
        return ok({
          found: true,
          hasAccount: Boolean(subject.account),
          customer: subject.account ? summarizeCustomer(subject.account) : null,
          recentOrders: orders.map(summarizeOrder),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "bigcommerce_list_customer_orders",
    {
      description:
        "List the customer's orders (account and guest checkouts with their email), newest " +
        "first, one page at a time. Use the order number from here with bigcommerce_get_order.",
      inputSchema: {
        ...LOOKUP_INPUT,
        limit: z.number().int().min(1).optional().describe("Orders per page (default 10, max 50)."),
        page: z.number().int().min(1).optional().describe("Page number (default 1)."),
      },
      annotations: READ,
    },
    async ({ email, phone, limit, page }, extra) => {
      try {
        const subject = await resolveSubject(extra, { email, phone });
        const perPage = Math.min(limit ?? 10, 50);
        const orders = await ordersFor(subject, { limit: perPage, page: page ?? 1 });
        return ok({
          page: page ?? 1,
          orders: orders.map(summarizeOrder),
          ...(orders.length === perPage
            ? { more: `Ask for page ${(page ?? 1) + 1} for older orders.` }
            : {}),
          ...(orders.length ? {} : { message: "No orders found. Ask for the order number." }),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerCustomerTools, summarizeCustomer, ordersFor };
