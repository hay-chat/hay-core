/**
 * Product tool.
 *
 *   bagy_search_products  GET /products?name= | ?reference= | ?ean=   (#listagem-de-produtos-get)
 *                         + GET /products/variants?product_id=       (variant price and stock)
 *
 * Read-only catalogue answers: price, running promotion, stock and, for the
 * best matches that have variants, each variant's options (colour, size…)
 * with its own price and stock. Products hidden from the storefront are left
 * out, so the agent never offers what shoppers can't buy. Cost prices are
 * never returned.
 */

const { z } = require("zod");
const { bagyList } = require("../lib/client");
const { ok, fail, toolError, money, flag, text, date, fold, READ } = require("../lib/format");

const SEARCH_LIMIT = 10;
const VARIANT_DETAIL_LIMIT = 3;

/** Promotional price when a promotion is running today, else null. */
function promotionalPrice(p) {
  const promo = money(p.promotional_price);
  if (!promo || promo <= 0) return null;
  const today = new Date().toISOString().slice(0, 10);
  const start = date(p.start_promotion);
  const end = date(p.end_promotion);
  if (start && today < start.slice(0, 10)) return null;
  if (end && today > end.slice(0, 10)) return null;
  return promo;
}

const visible = (p) => p.available_in_store === undefined || flag(p.available_in_store);

function summarizeProduct(p) {
  const stock = Number(p.stock);
  return {
    id: text(p.id),
    name: text(p.name),
    reference: text(p.reference),
    brand: text(p.brand),
    price: money(p.price),
    promotionalPrice: promotionalPrice(p),
    currency: "BRL",
    available: flag(p.available),
    stock: Number.isFinite(stock) ? stock : null,
    hasVariants: flag(p.has_variation),
    url: text(p.url?.https) || text(p.url?.http),
  };
}

function summarizeVariant(v) {
  const stock = Number(v.stock);
  return {
    id: text(v.id),
    options: (v.Sku || [])
      .filter((s) => s && text(s.type) && text(s.value))
      .map((s) => ({ name: text(s.type), value: text(s.value) })),
    reference: text(v.reference),
    ean: text(v.ean),
    price: money(v.price),
    promotionalPrice: promotionalPrice(v),
    available: v.available === undefined ? null : flag(v.available),
    stock: Number.isFinite(stock) ? stock : null,
  };
}

async function searchProducts(query) {
  const q = query.trim();
  const lookups = [{ name: q }];
  // A code-like term (no spaces) may be a reference/SKU or an EAN barcode.
  if (!/\s/.test(q)) lookups.push({ reference: q });
  if (/^\d{8,14}$/.test(q)) lookups.push({ ean: q });
  const pages = await Promise.all(
    lookups.map((filter) =>
      bagyList("/products", "Products", "Product", { ...filter, limit: SEARCH_LIMIT }),
    ),
  );
  const seen = new Map();
  for (const { items } of pages) {
    for (const p of items) if (text(p.id) && !seen.has(text(p.id))) seen.set(text(p.id), p);
  }
  return [...seen.values()].filter(visible);
}

/** Variants of one product (max 50, the API's page limit). */
async function variantsOf(productId) {
  const { items } = await bagyList("/products/variants", "Variants", "Variant", {
    product_id: productId,
    limit: 50,
  });
  return items.map(summarizeVariant);
}

/** Keep the variants whose option values contain every word of `option` ("azul 38"). */
function matchVariants(variants, option) {
  const words = fold(option).split(" ").filter(Boolean);
  return variants.filter((v) => {
    const label = fold(v.options.map((o) => o.value).join(" "));
    return words.every((w) => label.split(" ").includes(w) || label.includes(w));
  });
}

function registerProductTools(server) {
  server.registerTool(
    "bagy_search_products",
    {
      description:
        "Search the store's products by name, reference/SKU or EAN barcode. Returns up to 10 " +
        "matches with price, running promotion, stock, availability and link; for the first " +
        `${VARIANT_DETAIL_LIMIT} matches with variants (colour, size…) it also returns each ` +
        'variant\'s price and stock. Pass option (e.g. "azul 38") to check one variant.',
      inputSchema: {
        query: z
          .string()
          .describe('What the customer is looking for, e.g. "tênis azul", a reference or an EAN.'),
        option: z
          .string()
          .optional()
          .describe('Variant the customer asked about, e.g. "38" or "azul 38".'),
      },
      annotations: READ,
    },
    async ({ query, option }) => {
      try {
        if (!String(query || "").trim()) throw toolError("BAD_INPUT", "Pass a search term.");
        const products = await searchProducts(query);
        if (!products.length) {
          return ok({
            found: 0,
            products: [],
            message: `No product matches "${query.trim()}". Try a shorter or different word.`,
          });
        }
        const shown = products.slice(0, SEARCH_LIMIT).map(summarizeProduct);
        const withVariants = shown.filter((p) => p.hasVariants).slice(0, VARIANT_DETAIL_LIMIT);
        const variantLists = await Promise.all(withVariants.map((p) => variantsOf(p.id)));
        const wantedOption = text(option);
        withVariants.forEach((product, i) => {
          const all = variantLists[i];
          if (!wantedOption) {
            product.variants = all;
            return;
          }
          const matched = matchVariants(all, wantedOption);
          product.optionMatched = matched.length > 0;
          product.variants = matched.length ? matched : all;
        });
        return ok({
          found: products.length,
          products: shown,
          more:
            products.length > SEARCH_LIMIT
              ? `${products.length - SEARCH_LIMIT} more matches not shown; ask the customer to be more specific.`
              : null,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerProductTools, promotionalPrice };
