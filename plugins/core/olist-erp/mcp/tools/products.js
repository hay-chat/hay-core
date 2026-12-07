/**
 * Product tool — "do you have it in stock?", "how much is it?".
 *
 *   olisterp_search_products  GET /produtos (gtin | codigo | nome, active only)
 *                             → GET /estoque/{id} for each match
 *
 * Cost prices and suppliers are never returned: they are the merchant's.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { olistGetOrNull } = require("../lib/client");
const { handle, compact } = require("../lib/format");
const { olistList, money } = require("../lib/olist");

const MAX_PRODUCTS = 5;

/** Barcodes (GTIN-8/12/13/14) are all digits; SKUs and names are anything else. */
const isGtin = (q) => /^\d{8}$|^\d{12,14}$/.test(q);

async function searchProducts(query) {
  if (isGtin(query)) {
    const byGtin = await olistList("/produtos", { gtin: query, situacao: "A", limit: 10 });
    if (byGtin.length) return byGtin;
  }
  const bySku = await olistList("/produtos", { codigo: query, situacao: "A", limit: 10 });
  if (bySku.length) return bySku;
  return olistList("/produtos", { nome: query, situacao: "A", limit: 20 });
}

function shapeProduct(product, stock) {
  const price = money(product.precos?.preco);
  const promo = money(product.precos?.precoPromocional);
  const available = stock ? Number(stock.disponivel) : null;
  return compact({
    product_id: product.id,
    sku: product.sku,
    name: product.descricao,
    gtin: product.gtin,
    unit: product.unidade,
    category: product.categoria?.caminhoCompleto || product.categoria?.nome,
    priceBRL: price,
    promotionalPriceBRL: promo && price && promo < price ? promo : null,
    stock: stock
      ? compact({
          available: Number.isFinite(available) ? available : null,
          inStock: Number.isFinite(available) ? available > 0 : null,
          reserved: Number(stock.reservado) || null,
        })
      : null,
    hasVariations: product.tipo === "V" || product.tipoVariacao === "P" ? true : null,
  });
}

function registerProductTools(server) {
  server.tool(
    "olisterp_search_products",
    "Find products in Olist ERP (Tiny) by name, SKU (código) or barcode (GTIN/EAN) and see " +
      "their price, promotional price and the stock available to sell (balance minus " +
      "reservations, all warehouses). Only active products. Returns up to 5 matches; if the " +
      "product the customer means is not among them, ask for the exact name or SKU.",
    {
      query: z
        .string()
        .describe(
          "Product name (or part of it), SKU or barcode, e.g. 'camiseta azul' or 'CAM-001'.",
        ),
    },
    handle(async ({ query }) => {
      const q = String(query || "").trim();
      if (q.length < 2) throw toolError("BAD_INPUT", "Give at least two characters to search.");

      const found = await searchProducts(q);
      if (!found.length) {
        throw toolError(
          "NOT_FOUND",
          `No active product matches "${q}". Ask the customer for another name, the SKU or the ` +
            "barcode.",
        );
      }

      const top = found.slice(0, MAX_PRODUCTS);
      const stocks = await Promise.all(top.map((p) => olistGetOrNull(`/estoque/${p.id}`)));
      const products = top.map((p, i) => shapeProduct(p, stocks[i]));
      return {
        products,
        ...(found.length > top.length ? { more: found.length - top.length } : {}),
        summary: products
          .map(
            (p) =>
              `${p.name}${p.sku ? ` (${p.sku})` : ""}: ` +
              (p.priceBRL !== undefined ? `R$ ${p.priceBRL.toFixed(2)}` : "no price") +
              (p.promotionalPriceBRL !== undefined
                ? `, on sale R$ ${p.promotionalPriceBRL.toFixed(2)}`
                : "") +
              (p.stock?.available !== undefined
                ? `, ${p.stock.available > 0 ? `${p.stock.available} available` : "out of stock"}`
                : ", stock unknown"),
          )
          .join(" | "),
      };
    }),
  );
}

module.exports = { registerProductTools };
