/**
 * Customer tools: find a customer (CL profile + recent orders) and list their
 * orders, by email or CPF/CNPJ. Both return a person's data, so they are
 * `customerData` tools: a verified customer only ever gets their own records.
 *
 *   GET /api/dataentities/CL/search       Master Data v1 (Dynamic Storage › Read only documents)
 *   GET /api/oms/pvt/orders?q=…           fulltext on client email or document (OMS › List Orders)
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  verifiedEmail,
  assertOwnsRecord,
  NOT_VERIFIED,
} = require("@hay/plugin-sdk/identity");
const { vtexApi } = require("../lib/client");
const { ok, fail, digits, text } = require("../lib/format");
const { searchProfiles, shapeProfile, profileContacts } = require("../lib/customers");
const { summarizeListItem } = require("../lib/orders");

const LOOKUP = {
  email: z.string().optional().describe("Email the customer uses at the store."),
  document: z
    .string()
    .optional()
    .describe("CPF or CNPJ, with or without dots and dashes, e.g. 123.456.789-09."),
};

/**
 * What to search by, after the identity rules: staff search what they ask
 * for; a verified customer only their own email, or a CPF whose profile is
 * theirs. Returns `{ email }` or `{ document, profile }`.
 */
async function lookupKey(args, extra) {
  const identity = callerIdentity(extra);
  const email = text(args.email);
  const document = digits(args.document);
  if (document && !email) {
    if (document.length !== 11 && document.length !== 14) {
      throw toolError("BAD_INPUT", "A CPF has 11 digits and a CNPJ 14. Ask the customer again.");
    }
    if (identity.trust === "staff") return { document, profile: null };
    if (identity.trust !== "verified") throw toolError("PRECONDITION", NOT_VERIFIED);
    const [profile] = await searchProfiles({ document }, { limit: 1 });
    if (!profile) {
      throw toolError(
        "PRECONDITION",
        "No customer profile has that CPF/CNPJ, so it cannot be confirmed as this customer's. " +
          "Look them up by their email instead.",
      );
    }
    assertOwnsRecord(identity, profileContacts(profile));
    return { document, profile };
  }
  const allowed = verifiedEmail(identity, email ?? undefined);
  if (!allowed) throw toolError("BAD_INPUT", "Pass the customer's email or CPF/CNPJ.");
  return { email: allowed.trim().toLowerCase() };
}

/** GET /api/oms/pvt/orders?q=… newest first. VTEX serves at most 30 pages. */
async function listOrders(term, { perPage, page }) {
  if (term.includes("+")) {
    throw toolError(
      "BAD_INPUT",
      "VTEX order search cannot handle a '+' in an email. Search by the customer's CPF/CNPJ or " +
        "open the order by its number instead.",
    );
  }
  const res = await vtexApi("GET", "/api/oms/pvt/orders", {
    query: { q: term, per_page: perPage, page, orderBy: "creationDate,desc" },
  });
  return {
    items: (res?.list || []).map(summarizeListItem),
    total: res?.paging?.total ?? 0,
    pages: res?.paging?.pages ?? 0,
  };
}

function registerCustomerTools(server) {
  server.tool(
    "vtex_find_customer",
    "Find a customer by email or CPF/CNPJ: their profile (name, email, phone, masked " +
      "document) and their 5 most recent orders with status, so the next step needs no other " +
      "lookup. found=false when nothing matches.",
    LOOKUP,
    async (args, extra) => {
      try {
        const key = await lookupKey(args, extra);
        const [profiles, orders] = await Promise.all([
          key.profile
            ? [key.profile]
            : searchProfiles(key.email ? { email: key.email } : { document: key.document }),
          listOrders(key.email ?? key.document, { perPage: 5, page: 1 }),
        ]);
        const profile = profiles[0] ?? null;
        if (!profile && !orders.items.length) {
          return ok({
            found: false,
            message:
              "No customer or orders match. Ask for the email or CPF used at checkout, or the " +
              "order number.",
          });
        }
        return ok({
          found: true,
          customer: profile ? shapeProfile(profile) : null,
          profilesFound: profiles.length,
          ordersCount: orders.total,
          recentOrders: orders.items,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "vtex_list_customer_orders",
    "List a customer's orders by email or CPF/CNPJ, newest first, one page at a time: order " +
      "number, date, status in plain words, total, payment method and delivery estimate. " +
      "Orders from the last two years only.",
    {
      ...LOOKUP,
      limit: z.number().int().optional().describe("Orders per page (default 10, max 20)."),
      page: z.number().int().optional().describe("Page number (default 1, max 30)."),
    },
    async (args, extra) => {
      try {
        const key = await lookupKey(args, extra);
        const perPage = Math.min(Math.max(args.limit ?? 10, 1), 20);
        const page = Math.min(Math.max(args.page ?? 1, 1), 30);
        const { items, total, pages } = await listOrders(key.email ?? key.document, {
          perPage,
          page,
        });
        return ok({
          items,
          page,
          totalPages: Math.min(pages, 30),
          total,
          ...(items.length ? {} : { message: "No orders found for that customer." }),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerCustomerTools };
