/**
 * kiwify_list_products: what the store sells, with prices, offers and
 * subscription plans, so the agent can answer "how much is the course?".
 */

const { z } = require("zod");
const { toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const { listProducts, getProduct, shapeProduct } = require("../lib/products");

const MAX_LISTED = 20;
/** Open the details (offers, plans) when the search narrows to this many products. */
const MAX_DETAILED = 3;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

const fold = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();

function registerProductTools(server) {
  server.registerTool(
    "kiwify_list_products",
    {
      description:
        "List the store's Kiwify products (courses, memberships, ebooks, events…) with price, " +
        "one-time or subscription, and status. Pass `query` to find one by name: when it " +
        "matches up to 3 products, their offers and subscription plans (frequency, price, " +
        "trial days) are included.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Part of the product name, any case or accents (e.g. "fotografia").'),
        include_inactive: z
          .boolean()
          .optional()
          .describe("Also list products that are not active (default false)."),
      },
    },
    async ({ query, include_inactive }) => {
      try {
        const { products, truncated } = await listProducts();
        const q = fold(query);
        const matches = products
          .filter((p) => include_inactive || !p.status || p.status === "active")
          .filter((p) => !q || fold(p.name).includes(q));
        const detailed = q && matches.length <= MAX_DETAILED;
        const listed = await Promise.all(
          matches
            .slice(0, MAX_LISTED)
            .map(async (p) => shapeProduct(p, detailed ? await getProduct(p.id) : undefined)),
        );
        return ok({
          found: matches.length > 0,
          count: matches.length,
          products: listed,
          more: matches.length > MAX_LISTED ? matches.length - MAX_LISTED : undefined,
          truncated: truncated || undefined,
          summary: matches.length
            ? listed
                .map(
                  (p) =>
                    `${p.name}${p.price !== null ? ` (${[p.currency, p.price.toFixed(2)].filter(Boolean).join(" ")})` : ""}`,
                )
                .join("; ")
            : q
              ? `No product matches "${query}".`
              : "The store has no active products.",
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
