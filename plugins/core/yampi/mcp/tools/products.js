/**
 * Catalog tools.
 *
 *   yampi_search_products   GET /catalog/products?q=&active=1&include=skus
 *   yampi_check_stock       GET /catalog/products/{id}/stocks (after resolving by id, SKU code or name)
 *
 * Docs: https://docs.yampi.com.br/api-reference/catalogo/produtos/listar-produtos
 *       https://docs.yampi.com.br/api-reference/catalogo/produtos/listar-estoques-de-todos-os-skus-de-um-produto
 *
 * SKU price: `price_discount` is the promotional price and, when above zero,
 * replaces the list price `price_sale`.
 */

const { z } = require("zod");
const { yampiApi, yampiList, unwrap, rel, YampiApiError } = require("../lib/client");
const { ok, fail, toolError, money, num, READ } = require("../lib/format");

function skuPrice(sku) {
  const promo = num(sku.price_discount);
  return promo > 0 ? promo : num(sku.price_sale);
}

function summarizeSku(sku) {
  return {
    id: sku.id,
    sku: sku.sku || null,
    title: sku.title || null,
    price: money(skuPrice(sku)),
    listPrice: num(sku.price_discount) > 0 ? money(sku.price_sale) : null,
    inStock:
      sku.blocked_sale === true
        ? false
        : sku.quantity_managed === false || num(sku.total_in_stock) > 0,
    stock: sku.quantity_managed === false ? null : num(sku.total_in_stock),
    blockedSale: sku.blocked_sale === true,
  };
}

function summarizeProduct(p) {
  const skus = rel(p.skus, []).map(summarizeSku);
  return {
    id: p.id,
    name: p.name || null,
    url: p.url || null,
    active: p.active !== false,
    inStock: skus.length ? skus.some((s) => s.inStock) : num(p.total_in_stock) > 0,
    skus: skus.slice(0, 20),
  };
}

const norm = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();

async function searchProducts(query, limit) {
  const { items, total } = await yampiList("/catalog/products", {
    q: query,
    active: 1,
    include: ["skus"],
    limit,
  });
  return { items, total };
}

/** One product id from `{ product_id, sku, product_name }`; ambiguity returns candidates. */
async function resolveProduct({ product_id: productId, sku, product_name: name }) {
  if (productId) return { productId: String(productId).trim(), skuCode: sku?.trim() || null };
  if (sku) {
    const code = sku.trim();
    const { items } = await searchProducts(code, 20);
    for (const product of items) {
      const hit = rel(product.skus, []).find((s) => norm(s.sku) === norm(code));
      if (hit) return { productId: String(product.id), skuCode: hit.sku };
    }
    throw toolError(
      "NOT_FOUND",
      `No SKU "${code}" in the catalog. Ask for the product name and use yampi_search_products.`,
    );
  }
  if (name) {
    const { items } = await searchProducts(name.trim(), 10);
    if (!items.length) {
      throw toolError("NOT_FOUND", `No product matches "${name}". Try another word.`);
    }
    const exact = items.filter((p) => norm(p.name) === norm(name));
    const pick = exact.length === 1 ? exact[0] : items.length === 1 ? items[0] : null;
    if (!pick) {
      throw toolError(
        "BAD_INPUT",
        `"${name}" matches several products. Ask the customer which one, then pass its product_id.`,
        { details: { matches: items.slice(0, 10).map((p) => ({ id: p.id, name: p.name })) } },
      );
    }
    return { productId: String(pick.id), skuCode: null };
  }
  throw toolError("BAD_INPUT", "Pass product_id, sku or product_name.");
}

function registerProductTools(server) {
  server.registerTool(
    "yampi_search_products",
    {
      description:
        "Search active products by name or keyword: each product with its link and its " +
        "variants (SKU code, title, current price, list price when on sale, stock). Use for " +
        "'do you have…', 'how much is…' and 'is it in stock' questions.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe('What the customer is looking for, e.g. "camiseta azul".'),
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
        const { items, total } = await searchProducts(query.trim(), perPage);
        return ok({
          query,
          total,
          products: items.map(summarizeProduct),
          ...(items.length ? {} : { message: `No product matches "${query}".` }),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "yampi_check_stock",
    {
      description:
        "Check stock for a product's variants across the store's warehouses: units available, " +
        "whether sales are blocked and the shipping lead time in days. Pass the product id, a " +
        "SKU code, or the product name.",
      inputSchema: {
        product_id: z
          .string()
          .optional()
          .describe("Yampi product id (from yampi_search_products)."),
        sku: z
          .string()
          .optional()
          .describe("SKU code, e.g. CAM-AZ-M. Narrows the answer to that variant."),
        product_name: z.string().optional().describe("Product name when you have no id or SKU."),
      },
      annotations: READ,
    },
    async (args) => {
      try {
        const { productId, skuCode } = await resolveProduct(args);
        let rows;
        try {
          const payload = await yampiApi(
            "GET",
            `/catalog/products/${encodeURIComponent(productId)}/stocks`,
            {
              fresh: true,
            },
          );
          rows = Array.isArray(payload?.data) ? payload.data : [unwrap(payload)].filter(Boolean);
        } catch (err) {
          if (err instanceof YampiApiError && err.status === 404) {
            throw toolError(
              "NOT_FOUND",
              `Product ${productId} not found. Search with yampi_search_products.`,
            );
          }
          throw err;
        }
        const variants = rows
          .filter((r) => !skuCode || norm(r.sku) === norm(skuCode))
          .map((r) => ({
            skuId: r.id,
            sku: r.sku || null,
            name: r.name || null,
            available: r.quantity_managed === false ? null : num(r.total_in_stock),
            stockManaged: r.quantity_managed !== false,
            blockedSale: r.blocked_sale === true,
            inStock:
              r.blocked_sale !== true &&
              (r.quantity_managed === false || num(r.total_in_stock) > 0),
            shipsInDays: r.total_delivery_time ?? null,
          }));
        if (!variants.length) {
          throw toolError(
            "NOT_FOUND",
            `No stock information for ${skuCode || `product ${productId}`}.`,
          );
        }
        return ok({ productId, variants });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerProductTools, summarizeSku, skuPrice };
