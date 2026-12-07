/**
 * Catalog tool.
 *
 *   bigcommerce_search_products   GET /v3/catalog/products?keyword=&is_visible=true&include=variants
 *
 * Docs: https://docs.bigcommerce.com/developer/api-reference/rest/admin/catalog/products/get-products
 *       https://docs.bigcommerce.com/developer/api-reference/rest/admin/catalog/product-variants/get-product-variants
 *
 * Price: `calculated_price` is the storefront price (sale price when set). It
 * may differ for customer groups or channel price lists, which the Catalog API
 * does not apply. Stock follows `inventory_tracking`: `none` (not tracked),
 * `product` (product.inventory_level) or `variant` (variant.inventory_level),
 * for the default location only.
 */

const { z } = require("zod");
const { bcListV3 } = require("../lib/client");
const { ok, fail, num, money, clean, READ } = require("../lib/format");
const { getStore } = require("../lib/store");

const MAX_VARIANTS = 20;

function variantLabel(v) {
  const parts = (v.option_values || [])
    .map((o) =>
      o.option_display_name && o.label ? `${o.option_display_name}: ${o.label}` : o.label,
    )
    .filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

function stockOf(tracking, level, purchasable) {
  if (!purchasable) return { inStock: false, stock: tracking === "none" ? null : num(level) };
  if (tracking === "none") return { inStock: true, stock: null };
  return { inStock: num(level) > 0, stock: num(level) };
}

function summarizeProduct(p, { currency, storefrontUrl }) {
  const purchasable = p.availability !== "disabled";
  const tracking = p.inventory_tracking || "none";
  const onSale = num(p.sale_price) > 0 && num(p.sale_price) < num(p.price);
  const variants = (p.variants || []).filter((v) => (v.option_values || []).length > 0);
  const projectedVariants = variants.slice(0, MAX_VARIANTS).map((v) => {
    const vPurchasable = purchasable && v.purchasing_disabled !== true;
    const level = tracking === "variant" ? v.inventory_level : p.inventory_level;
    return {
      variantId: v.id,
      sku: clean(v.sku),
      options: variantLabel(v),
      price: money(v.calculated_price ?? p.calculated_price, currency),
      ...stockOf(tracking, level, vPurchasable),
    };
  });
  const productStock =
    tracking === "variant"
      ? {
          inStock: projectedVariants.some((v) => v.inStock),
          stock: projectedVariants.reduce((sum, v) => sum + (v.stock ?? 0), 0),
        }
      : stockOf(tracking, p.inventory_level, purchasable);
  const path = p.custom_url && p.custom_url.url;
  return {
    productId: p.id,
    name: clean(p.name),
    sku: clean(p.sku),
    url: storefrontUrl && path ? `${storefrontUrl}${path}` : null,
    price: money(p.calculated_price ?? p.price, currency),
    regularPrice: onSale ? money(p.price, currency) : null,
    availability: p.availability || null,
    preorder: p.availability === "preorder",
    stockTracked: tracking !== "none",
    ...productStock,
    variants: projectedVariants,
    ...(variants.length > MAX_VARIANTS
      ? { moreVariants: `${variants.length - MAX_VARIANTS} more variants not shown.` }
      : {}),
  };
}

function registerProductTools(server) {
  server.registerTool(
    "bigcommerce_search_products",
    {
      description:
        "Search visible products by name, keyword, SKU or brand: price (sale price when on " +
        "sale), regular price, availability (available, disabled, preorder), stock and each " +
        "variant (options, SKU, price, stock), with the storefront link. Use for 'do you " +
        "have…', 'how much is…' and 'is it in stock' questions.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe('What the customer is looking for, e.g. "blue hoodie" or a SKU.'),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Products to return (default 5, max 20)."),
      },
      annotations: READ,
    },
    async ({ query, limit }) => {
      try {
        const perPage = Math.min(limit ?? 5, 20);
        const [store, { items, total }] = await Promise.all([
          getStore(),
          bcListV3("/v3/catalog/products", {
            keyword: query.trim(),
            is_visible: true,
            include: ["variants"],
            limit: perPage,
          }),
        ]);
        return ok({
          query,
          total,
          products: items.map((p) => summarizeProduct(p, store)),
          note: "Prices are the store's list prices; customer-group or channel prices may differ at checkout.",
          ...(items.length ? {} : { message: `No product matches "${query}". Try another word.` }),
          ...(total !== null && total > items.length
            ? { more: `${total - items.length} more products match; narrow the search.` }
            : {}),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerProductTools, summarizeProduct };
