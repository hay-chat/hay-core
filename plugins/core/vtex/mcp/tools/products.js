/**
 * Product tools: find products with their SKUs, price and storefront
 * availability, and check a SKU's stock per warehouse.
 *
 *   GET /api/catalog_system/pub/products/search?ft=…|fq=…   Search API (public, no License Manager resource)
 *   GET /api/logistics/pvt/inventory/skus/{skuId}          Logistics › Logistics inventory read only
 */

const { z } = require("zod");
const { toolError, isToolError } = require("@hay/plugin-sdk/tool-errors");
const { vtexApi } = require("../lib/client");
const { ok, fail, text } = require("../lib/format");

const MAX_RESULTS = 10;

const PRODUCT_LOOKUP = {
  query: z.string().optional().describe('Words to search for, e.g. "tênis corrida azul".'),
  sku_id: z.string().optional().describe("VTEX SKU id, e.g. 310118469."),
  ref_id: z.string().optional().describe("Reference code (RefId) of the SKU or product."),
  ean: z.string().optional().describe("EAN / barcode."),
};

/** Search params from whichever identifier was given (most precise first). */
function searchParams({ query, sku_id: skuId, ref_id: refId, ean }) {
  if (text(skuId)) return { fq: `skuId:${text(skuId)}` };
  if (text(refId)) return { fq: `alternateIds_RefId:${text(refId)}` };
  if (text(ean)) return { fq: `alternateIds_Ean:${text(ean)}` };
  if (text(query)) return { ft: text(query) };
  throw toolError("BAD_INPUT", "Pass a search term, a SKU id, a RefId or an EAN.");
}

async function searchProducts(args, limit) {
  const rows = await vtexApi("GET", "/api/catalog_system/pub/products/search", {
    query: { ...searchParams(args), _from: 0, _to: limit - 1 },
  });
  return Array.isArray(rows) ? rows : [];
}

const stripHtml = (html) =>
  String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function shapeSku(item) {
  const sellers = item.sellers || [];
  const seller = sellers.find((s) => s.sellerDefault) || sellers[0] || null;
  const offer = seller?.commertialOffer || {};
  const quantity = Number(offer.AvailableQuantity ?? 0);
  return {
    skuId: item.itemId,
    name: item.nameComplete || item.name,
    ean: text(item.ean),
    refId: (item.referenceId || []).find((r) => r.Key === "RefId")?.Value ?? null,
    price: offer.Price ?? null,
    listPrice: offer.ListPrice ?? null,
    available: offer.IsAvailable ?? quantity > 0,
    availableQuantity: quantity,
    seller: seller?.sellerName ?? null,
  };
}

function shapeProduct(p) {
  const description = stripHtml(p.description);
  return {
    productId: p.productId,
    name: p.productName,
    brand: p.brand ?? null,
    link: p.link ?? null,
    description: description.length > 300 ? `${description.slice(0, 300)}…` : description,
    skus: (p.items || []).map(shapeSku),
  };
}

function registerProductTools(server) {
  server.tool(
    "vtex_search_products",
    "Find products by words, SKU id, RefId or EAN. Returns up to 10 products with their SKUs " +
      "(variants), price and list price in the store currency, and whether each SKU can be " +
      "bought on the storefront. For per-warehouse stock use vtex_check_inventory.",
    {
      ...PRODUCT_LOOKUP,
      limit: z.number().int().optional().describe("Products to return (default 5, max 10)."),
    },
    async (args) => {
      try {
        const limit = Math.min(Math.max(args.limit ?? 5, 1), MAX_RESULTS);
        const products = await searchProducts(args, limit);
        if (!products.length) {
          return ok({
            found: false,
            products: [],
            message: "No products match. Try fewer or different words.",
          });
        }
        return ok({ found: true, products: products.map(shapeProduct) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "vtex_check_inventory",
    "Check stock for one SKU: units available per warehouse (on hand minus reserved) and in " +
      "total. Pass the SKU id, or a RefId, EAN or product name to resolve it; when several " +
      "SKUs match (sizes, colours), returns them so you can ask which one.",
    PRODUCT_LOOKUP,
    async (args) => {
      try {
        let skuId = text(args.sku_id);
        let name = null;
        if (!skuId) {
          const products = await searchProducts(args, 5);
          const skus = products.flatMap((p) => (p.items || []).map(shapeSku));
          if (!skus.length) {
            throw toolError(
              "NOT_FOUND",
              "No product or SKU matches. Ask the customer for the exact product name or code.",
            );
          }
          if (skus.length > 1) {
            return ok({
              ambiguous: true,
              matches: skus.slice(0, MAX_RESULTS).map((s) => ({ skuId: s.skuId, name: s.name })),
              message: "Several SKUs match. Ask the customer which one, then pass its sku_id.",
            });
          }
          ({ skuId, name } = skus[0]);
        }

        let inventory;
        try {
          inventory = await vtexApi(
            "GET",
            `/api/logistics/pvt/inventory/skus/${encodeURIComponent(skuId)}`,
          );
        } catch (err) {
          if (isToolError(err) && err.code === "NOT_FOUND") {
            throw toolError(
              "NOT_FOUND",
              `No SKU ${skuId} in this store's inventory. Find the right SKU with ` +
                "vtex_search_products.",
            );
          }
          throw err;
        }
        const warehouses = (inventory?.balance || []).map((b) => ({
          warehouse: b.warehouseName ?? b.warehouseId,
          unlimited: Boolean(b.hasUnlimitedQuantity),
          available: b.hasUnlimitedQuantity
            ? null
            : Math.max(0, Number(b.totalQuantity ?? 0) - Number(b.reservedQuantity ?? 0)),
        }));
        const unlimited = warehouses.some((w) => w.unlimited);
        const totalAvailable = warehouses.reduce((sum, w) => sum + (w.available ?? 0), 0);
        return ok({
          skuId,
          name,
          inStock: unlimited || totalAvailable > 0,
          unlimited,
          totalAvailable: unlimited ? null : totalAvailable,
          warehouses,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerProductTools };
