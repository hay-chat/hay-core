/**
 * eduzz_list_products: what the producer sells, with price, payment type and
 * accepted methods, so the agent can answer "how much is the course?" and
 * "can I pay by Pix?". When a search narrows to a few products, their offers
 * (checkout links and prices) are included.
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-products
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-products-id-offers
 */

const { z } = require("zod");
const { toolErrorResult, isToolError } = require("@hay/plugin-sdk/tool-errors");
const { eduzzApi } = require("../lib/client");
const { amountOf } = require("../lib/sales");
const { ok, fold, formatMoney } = require("../lib/format");

const PAGE_SIZE = 100;
const MAX_PAGES = 3;
const MAX_LISTED = 20;
/** Open the offers when the search narrows to this many products. */
const MAX_DETAILED = 3;

const PAYMENT_TYPE = { oneTime: "one_time", subscription: "subscription", free: "free", open: "open_price" };
const METHOD_NAMES = { pix: "Pix", bankslip: "Boleto", card: "Credit card", multipleCards: "Multiple cards" };

async function listProducts() {
  const products = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const res = await eduzzApi("GET", "/myeduzz/v1/products", {
      scope: "myeduzz_products_read",
      query: { page, itemsPerPage: PAGE_SIZE },
    });
    const rows = Array.isArray(res?.items) ? res.items : [];
    products.push(...rows);
    const pages = Number(res?.pages);
    const more = Number.isFinite(pages) ? page < pages : rows.length === PAGE_SIZE;
    if (!more || !rows.length) return { products, truncated: false };
  }
  return { products, truncated: true };
}

async function offersOf(productId) {
  try {
    const res = await eduzzApi("GET", `/myeduzz/v1/products/${encodeURIComponent(productId)}/offers`, {
      scope: "myeduzz_products_read",
    });
    const rows = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
    return rows.map((o) => {
      const price = amountOf(o.defaultPrice);
      return {
        name: o.name || null,
        default: o.isDefault === true || undefined,
        price: price.amount,
        currency: price.currency,
        checkoutUrl: o.checkoutUrl || null,
      };
    });
  } catch (err) {
    if (isToolError(err) && ["NOT_FOUND", "SCOPE_MISSING"].includes(err.code)) return undefined;
    throw err;
  }
}

function shapeProduct(p) {
  const price = amountOf(p.payment?.price);
  const methods = Object.entries(p.payment?.methods || {})
    .filter(([, on]) => on === true)
    .map(([key]) => METHOD_NAMES[key] || key);
  return {
    productId: p.id,
    name: p.name || null,
    description: p.description ? String(p.description).slice(0, 300) : undefined,
    type: p.type || null,
    status: p.status || null,
    payment: PAYMENT_TYPE[p.payment?.type] || p.payment?.type || null,
    price: price.amount,
    currency: price.currency,
    paymentMethods: methods.length ? methods : undefined,
  };
}

function registerProductTools(server) {
  server.registerTool(
    "eduzz_list_products",
    {
      description:
        "List the producer's Eduzz products (courses, ebooks, memberships, events…) with " +
        "price, one-time or subscription, accepted payment methods (Pix, boleto, card) and " +
        "status. Pass `query` to find one by name: when it matches up to 3 products, their " +
        "offers with prices and checkout links are included.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Part of the product name, any case or accents (e.g. "lançamento").'),
        include_inactive: z
          .boolean()
          .optional()
          .describe("Also list inactive products (default false)."),
      },
    },
    async ({ query, include_inactive }) => {
      try {
        const { products, truncated } = await listProducts();
        const q = fold(query);
        const matches = products
          .filter((p) => include_inactive || !p.status || p.status === "active")
          .filter((p) => !q || fold(p.name).includes(q));
        const detailed = Boolean(q) && matches.length <= MAX_DETAILED;
        const listed = await Promise.all(
          matches.slice(0, MAX_LISTED).map(async (p) => {
            const shaped = shapeProduct(p);
            return detailed ? { ...shaped, offers: await offersOf(p.id) } : shaped;
          }),
        );
        return ok({
          found: matches.length > 0,
          count: matches.length,
          products: listed,
          more: matches.length > MAX_LISTED ? matches.length - MAX_LISTED : undefined,
          truncated: truncated || undefined,
          summary: matches.length
            ? listed
                .map((p) => `${p.name}${p.price !== null ? ` (${formatMoney(p.price, p.currency)})` : ""}`)
                .join("; ")
            : q
              ? `No product matches "${query}".`
              : "The producer has no active products.",
          next:
            matches.length > MAX_LISTED
              ? "Pass a `query` to narrow the list."
              : !matches.length && q
                ? "Call again without `query` to see every product."
                : undefined,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerProductTools };
