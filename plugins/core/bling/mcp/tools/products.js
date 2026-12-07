/**
 * Product tool: "do you have it / how much is it / is it in stock?".
 *
 *   bling_search_products   GET /produtos ?gtins[]= | ?codigos[]= | ?nome=   (active products)
 *
 * Stock is Bling's `estoque.saldoVirtualTotal`: the balance across warehouses
 * minus what open orders reserve. Cost price is never returned.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { blingApi } = require("../lib/client");
const { handle, compact, str, money } = require("../lib/format");
const { data } = require("../lib/lookups");

const MAX_PRODUCTS = 10;
const ACTIVE = 2; // criterio: `2` Ativos

const FORMATS = { S: "simple", V: "with_variations", E: "kit" };

function plainText(html) {
  const text = String(html || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

function shapeProduct(product) {
  const stock = product.estoque?.saldoVirtualTotal;
  const isService = product.tipo === "S" || product.tipo === "N";
  return compact({
    product_id: product.id,
    name: str(product.nome),
    sku: str(product.codigo),
    price: product.preco,
    currency: "BRL",
    stock: typeof stock === "number" ? stock : null,
    inStock: isService ? null : typeof stock === "number" ? stock > 0 : null,
    format: FORMATS[product.formato] || null,
    variationOf: product.idProdutoPai || null,
    description: plainText(product.descricaoCurta) || null,
    imageUrl: str(product.imagemURL),
  });
}

async function searchProducts(query) {
  const q = query.trim();
  const base = { criterio: ACTIVE, limite: MAX_PRODUCTS + 1 };
  const list = async (extra) => data(await blingApi("GET", "/produtos", { query: { ...base, ...extra } })) || [];

  if (/^\d{8,14}$/.test(q)) {
    const byGtin = await list({ "gtins[]": [q] });
    if (byGtin.length) return byGtin;
  }
  if (!/\s/.test(q)) {
    const bySku = await list({ "codigos[]": [q] });
    if (bySku.length) return bySku;
  }
  return list({ nome: q });
}

function registerProductTools(server) {
  server.tool(
    "bling_search_products",
    "Search the store's active products in Bling by name, SKU (código) or barcode (GTIN/EAN): " +
      "name, SKU, price, stock available (after reservations) and whether it is in stock. Up to 10 " +
      "results; narrow the search when there are more.",
    {
      query: z
        .string()
        .describe("What the customer asked for: a product name (e.g. camiseta azul), a SKU or a barcode."),
      in_stock_only: z.boolean().optional().describe("Only return products with stock available."),
    },
    handle(async ({ query, in_stock_only }) => {
      if (!String(query || "").trim()) {
        throw toolError("BAD_INPUT", "Say which product to look for (name, SKU or barcode).");
      }
      let products = (await searchProducts(query)).map(shapeProduct);
      const more = products.length > MAX_PRODUCTS;
      products = products.slice(0, MAX_PRODUCTS);
      if (in_stock_only) products = products.filter((p) => p.inStock !== false);
      if (!products.length) {
        throw toolError(
          "NOT_FOUND",
          `No active product matches "${query.trim()}"${in_stock_only ? " with stock available" : ""}. ` +
            "Try a shorter name or another word the customer used.",
        );
      }
      return compact({
        products,
        more: more ? "More products match; ask the customer for details (size, colour, model)." : null,
        summary: products
          .map(
            (p) =>
              `${p.name}${p.sku ? ` (SKU ${p.sku})` : ""}: ${money(p.price) || "no price"}, ` +
              (p.inStock === null ? "stock not tracked" : p.inStock ? `${p.stock} in stock` : "out of stock"),
          )
          .join(" | "),
      });
    }),
  );
}

module.exports = { registerProductTools, shapeProduct };
