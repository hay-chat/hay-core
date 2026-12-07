/**
 * Catalog tool: "do you sell it / how much is it / is it in stock?".
 *
 *   conta_azul_search_catalog   GET /v1/produtos?busca=&status=ATIVO   (name, EAN or SKU)
 *                               GET /v1/servicos?busca_textual=        (name, code or description)
 *
 * OpenAPI "Produtos" (https://developers.contaazul.com/open-api-docs/open-api-inventory) and
 * "Serviços" (https://developers.contaazul.com/open-api-docs/open-api-service). Cost prices
 * (custo_medio, custo) are never returned.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { caGet } = require("../lib/client");
const { handle, compact, str, num, money } = require("../lib/format");

const MAX_RESULTS = 10;

function plainText(value) {
  const text = String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 300 ? `${text.slice(0, 297)}...` : text || null;
}

function shapeProduct(p) {
  const stock = num(p.saldo);
  return compact({
    kind: "product",
    product_id: p.id,
    name: str(p.nome),
    sku: str(p.codigo),
    ean: str(p.ean),
    price: num(p.valor_venda),
    currency: "BRL",
    stock,
    inStock: stock === null ? null : stock > 0,
  });
}

function shapeService(s) {
  return compact({
    kind: "service",
    service_id: s.id,
    name: plainText(s.descricao)?.slice(0, 120) || str(s.codigo),
    code: str(s.codigo),
    price: num(s.preco),
    currency: "BRL",
  });
}

/** The service list is documented as an array of pages ([{ itens, paginacao }]); accept a plain page too. */
function serviceItems(body) {
  const pages = Array.isArray(body) ? body : body ? [body] : [];
  return pages.flatMap((page) => (Array.isArray(page?.itens) ? page.itens : []));
}

async function searchProducts(q) {
  const body = await caGet("/v1/produtos", { busca: q, status: "ATIVO", pagina: 1, tamanho_pagina: 20 });
  return (Array.isArray(body?.items) ? body.items : []).map(shapeProduct);
}

async function searchServices(q) {
  const body = await caGet("/v1/servicos", { busca_textual: q, pagina: 1, tamanho_pagina: 20 });
  return serviceItems(body)
    .filter((s) => !s.status || String(s.status).toUpperCase() === "ATIVO")
    .map(shapeService);
}

function line(r) {
  const price = money(r.price) || "no price";
  if (r.kind === "service") return `${r.name} (service): ${price}`;
  const stock = r.inStock === undefined || r.inStock === null ? "stock not tracked" : r.inStock ? `${r.stock} in stock` : "out of stock";
  return `${r.name}${r.sku ? ` (SKU ${r.sku})` : ""}: ${price}, ${stock}`;
}

function registerCatalogTools(server) {
  server.tool(
    "conta_azul_search_catalog",
    "Search the business's active products and services in Conta Azul by name, SKU/code or barcode " +
      "(EAN): price, and stock for products. Up to 10 results; narrow the search when there are more.",
    {
      query: z.string().describe("What the customer asked for: a name (e.g. consultoria, camiseta azul), a SKU or an EAN."),
      kind: z.enum(["all", "products", "services"]).optional().describe("Search only products or only services. Default all."),
      in_stock_only: z.boolean().optional().describe("Only products with stock available (services are kept)."),
    },
    handle(async ({ query, kind, in_stock_only }) => {
      const q = String(query || "").trim();
      if (!q) throw toolError("BAD_INPUT", "Say what to look for (a name, SKU or barcode).");
      const scope = kind || "all";

      let results = [];
      if (scope !== "services") results.push(...(await searchProducts(q)));
      if (scope !== "products") results.push(...(await searchServices(q)));
      if (in_stock_only) results = results.filter((r) => r.kind === "service" || r.inStock !== false);

      if (!results.length) {
        throw toolError(
          "NOT_FOUND",
          `Nothing active in Conta Azul matches "${q}"${in_stock_only ? " with stock available" : ""}. ` +
            "Try a shorter name or another word the customer used.",
        );
      }
      const more = results.length > MAX_RESULTS;
      results = results.slice(0, MAX_RESULTS);
      return compact({
        results,
        more: more ? "More items match; ask the customer for details (model, size, plan)." : null,
        summary: results.map(line).join(" | "),
      });
    }),
  );
}

module.exports = { registerCatalogTools, shapeProduct, shapeService, serviceItems };
