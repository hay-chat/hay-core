/**
 * Product tools.
 *
 *   tray_search_products  GET /products?name= | ?reference= | ?ean=
 *   tray_get_product      GET /products/{id} + GET /products/variants?product_id=
 *
 * Read-only catalogue answers: price, promotion, stock and each variant's
 * options (colour, size…) with its own stock. Products hidden from the
 * storefront are left out, so the agent never offers what shoppers can't buy.
 */

const { z } = require("zod");
const { trayApi, trayList, TrayApiError } = require("../lib/client");
const { ok, fail, toolError, money, flag, text, date, fold, READ } = require("../lib/format");

const SEARCH_LIMIT = 10;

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
      trayList("/products", "Products", "Product", { ...filter, limit: SEARCH_LIMIT }),
    ),
  );
  const seen = new Map();
  for (const { items } of pages) {
    for (const p of items) if (text(p.id) && !seen.has(text(p.id))) seen.set(text(p.id), p);
  }
  return [...seen.values()].filter(visible);
}

async function getProductById(id) {
  try {
    const data = await trayApi("GET", `/products/${id}`);
    return data?.Product || null;
  } catch (err) {
    if (err instanceof TrayApiError && err.status === 404) return null;
    throw err;
  }
}

function registerProductTools(server) {
  server.registerTool(
    "tray_search_products",
    {
      description:
        "Search the store's products by name, reference/SKU or EAN barcode. Returns up to 10 " +
        "matches with price, running promotion, stock, whether it has variants and its link. " +
        "Open one with tray_get_product for variant stock (sizes, colours).",
      inputSchema: {
        query: z
          .string()
          .describe('What the customer is looking for, e.g. "tênis azul", a reference or an EAN.'),
      },
      annotations: READ,
    },
    async ({ query }) => {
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
        return ok({
          found: products.length,
          products: products.slice(0, SEARCH_LIMIT).map(summarizeProduct),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "tray_get_product",
    {
      description:
        "Get one product with every variant (colour, size…): price, promotion, stock and " +
        "availability per variant. Pass product_id from tray_search_products, or a reference. " +
        'Use option to check one variant, e.g. "azul 38".',
      inputSchema: {
        product_id: z.string().optional().describe("Product id from tray_search_products."),
        reference: z.string().optional().describe("The product's reference/SKU."),
        option: z
          .string()
          .optional()
          .describe('Variant the customer asked about, e.g. "38" or "azul 38".'),
      },
      annotations: READ,
    },
    async ({ product_id, reference, option }) => {
      try {
        const id = text(product_id);
        const ref = text(reference);
        if (!id && !ref) throw toolError("BAD_INPUT", "Pass product_id or reference.");
        let product = id ? await getProductById(id) : null;
        if (!product && ref) {
          const { items } = await trayList("/products", "Products", "Product", {
            reference: ref,
            limit: 5,
          });
          product = items.find((p) => fold(p.reference) === fold(ref)) || null;
        }
        if (!product || !visible(product)) {
          throw toolError(
            "NOT_FOUND",
            `No product ${id ? `with id ${id}` : `with reference ${ref}`} in the store. ` +
              "Search by name with tray_search_products.",
          );
        }
        const { items } = await trayList("/products/variants", "Variants", "Variant", {
          product_id: text(product.id),
          limit: 50,
        });
        let variants = items.map(summarizeVariant);
        let matched = null;
        if (option && variants.length) {
          const words = fold(option).split(" ").filter(Boolean);
          matched = variants.filter((v) => {
            const label = fold(v.options.map((o) => o.value).join(" "));
            return words.every((w) => label.split(" ").includes(w) || label.includes(w));
          });
          variants = matched.length ? matched : variants;
        }
        return ok({
          ...summarizeProduct(product),
          variants,
          ...(option
            ? {
                optionMatched: Boolean(matched && matched.length),
                optionNote:
                  matched && matched.length
                    ? null
                    : `No variant matches "${option}"; all variants are listed.`,
              }
            : {}),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerProductTools };
