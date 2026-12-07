/**
 * Product tool — "do you have X in stock?", "how much is Y?".
 *
 *   omie_search_products  ListarProdutosResumido (ean | produtosPorCodigo | descrição)
 *                         → ListarPosEstoque (lista_produtos, one call for all matches)
 *
 * Docs: https://app.omie.com.br/api/v1/geral/produtos/ and
 * https://app.omie.com.br/api/v1/estoque/consulta/ . Cost (CMC) is never returned.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, compact } = require("../lib/format");
const { omieCallOrNull } = require("../lib/client");
const { money, todayBr } = require("../lib/omie");

const MAX_PRODUCTS = 5;

async function listProducts(filter) {
  const res = await omieCallOrNull("geral/produtos", "ListarProdutosResumido", {
    pagina: 1,
    registros_por_pagina: 20,
    apenas_importado_api: "N",
    filtrar_apenas_omiepdv: "N",
    inativo: "N",
    ...filter,
  });
  return res?.produto_servico_resumido || [];
}

/** Barcode, then exact code (SKU), then description contains. */
async function searchProducts(query) {
  if (/^\d{8,14}$/.test(query)) {
    const byEan = await listProducts({ ean: query });
    if (byEan.length) return byEan;
  }
  if (!/\s/.test(query)) {
    const byCode = await listProducts({ produtosPorCodigo: [{ codigo: query }] });
    if (byCode.length) return byCode;
  }
  if (query.length < 3) return [];
  return listProducts({ filtrar_apenas_descricao: `%${query}%` });
}

/** Stock position of the matches, summed over the rows Omie returns per product. */
async function stockOf(products) {
  const res = await omieCallOrNull("estoque/consulta", "ListarPosEstoque", {
    nPagina: 1,
    nRegPorPagina: 50,
    dDataPosicao: todayBr(),
    cExibeTodos: "S",
    lista_produtos: products.map((p) => ({ nCodProd: Number(p.codigo_produto) })),
  });
  const byId = new Map();
  for (const row of res?.produtos || []) {
    const id = String(row.nCodProd);
    const prev = byId.get(id) || { balance: 0, reserved: 0, pending: 0 };
    byId.set(id, {
      balance: prev.balance + Number(row.nSaldo || 0),
      reserved: prev.reserved + Number(row.reservado || 0),
      pending: prev.pending + Number(row.nPendente || 0),
    });
  }
  return byId;
}

function registerProductTools(server) {
  server.tool(
    "omie_search_products",
    "Find active products in Omie by barcode (EAN), product code (SKU) or part of the name, " +
      "with the sale price and today's stock: balance, quantity reserved and quantity in open " +
      "sales orders. Returns up to 5 matches; if there are more, ask the customer for a more " +
      "specific name or the code.",
    {
      query: z
        .string()
        .min(1)
        .describe("Barcode, product code or part of the name, e.g. 'cadeira gamer' or 'CAD-001'."),
    },
    handle(async ({ query }) => {
      const q = query.trim();
      if (!q) throw toolError("BAD_INPUT", "Say which product to look for.");
      const found = await searchProducts(q);
      if (!found.length) {
        throw toolError(
          "NOT_FOUND",
          `No active product in Omie matches "${q}". Try another part of the name (at least 3 ` +
            "letters), the product code or the barcode.",
        );
      }

      const products = found.slice(0, MAX_PRODUCTS);
      let stock = null;
      try {
        stock = await stockOf(products);
      } catch (err) {
        // Prices are still worth answering with; say the stock could not be read.
        console.error("[omie] stock position failed:", err?.message || err);
      }

      const shaped = products.map((p) => {
        const s = stock?.get(String(p.codigo_produto));
        return compact({
          product_id: p.codigo_produto,
          code: p.codigo,
          name: p.descricao,
          price: money(p.valor_unitario),
          currency: "BRL",
          stock: s
            ? compact({ balance: s.balance, reserved: s.reserved || null, inOpenOrders: s.pending || null })
            : null,
        });
      });
      const first = shaped[0];
      return {
        products: shaped,
        moreMatches: found.length > shaped.length ? found.length - shaped.length : undefined,
        stockUnavailable: stock ? undefined : true,
        summary:
          (shaped.length === 1
            ? `${first.name}` +
              (first.price !== undefined ? `: R$ ${first.price.toFixed(2)}` : "") +
              (first.stock ? `, ${first.stock.balance} in stock` : "") +
              "."
            : `Found ${found.length} products; showing ${shaped.length}.`) +
          (stock ? "" : " Stock could not be read right now; do not promise availability."),
      };
    }),
  );
}

module.exports = { registerProductTools };
