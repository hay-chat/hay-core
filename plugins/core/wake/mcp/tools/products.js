/**
 * Product tool: catalog answers for "do you have X?", "how much?", "is it in stock?".
 *
 *   wake_search_products   GET /produtos/{sku}?tipoIdentificador=Sku   (exact SKU)
 *                          GET /produtos?somenteValidos=true&produtoVarianteIdDe=…   (name scan)
 *
 * Each row of the Wake catalog is a product variant (produtoVarianteId) of a
 * product (produtoId) with its own SKU, price (precoDe = list price, precoPor =
 * selling price) and, with camposAdicionais=Estoque, stock per distribution
 * centre (estoqueFisico − estoqueReservado). The public API has no name search,
 * so a name query scans the catalog with the documented cursor
 * (X-Ultimo-Produto-Variante-Id → produtoVarianteIdDe) up to SCAN_LIMIT variants
 * and says so when the catalog is larger. Cost price (precoCusto) never leaves.
 */

const { z } = require("zod");
const { wakeGet, wakeGetWithHeaders, pathSegment, WakeApiError } = require("../lib/client");
const { ok, fail, toolError, money, text, fold, READ } = require("../lib/format");

const PAGE_SIZE = 50;
const SCAN_LIMIT = 200;
const PRODUCT_LIMIT = 5;
const VARIANT_LIMIT = 10;

/** Sellable stock across distribution centres; null when stock was not returned. */
function stockOf(v) {
  const rows = Array.isArray(v.estoque) ? v.estoque : null;
  if (!rows) return { quantity: null, available: null, preOrder: false };
  const quantity = rows.reduce(
    (sum, r) => sum + Math.max(0, Number(r.estoqueFisico || 0) - Number(r.estoqueReservado || 0)),
    0,
  );
  const preOrder = rows.some((r) => r.permitePreVenda && Number(r.estoquePreVenda || 0) > 0);
  return { quantity, available: quantity > 0 || preOrder, preOrder };
}

function projectVariant(v) {
  const listPrice = money(v.precoDe);
  const price = money(v.precoPor);
  return {
    variantId: v.produtoVarianteId ?? null,
    sku: text(v.sku),
    name: text(v.nome),
    price: {
      currency: "BRL",
      price,
      listPrice: listPrice && price && Number(listPrice) > Number(price) ? listPrice : null,
    },
    stock: stockOf(v),
    extraDeliveryDays: Number(v.prazoEntrega) > 0 ? Number(v.prazoEntrega) : null,
  };
}

/** Group variant rows into products (first PRODUCT_LIMIT, VARIANT_LIMIT variants each). */
function groupProducts(variants) {
  const byProduct = new Map();
  for (const v of variants) {
    const key = v.produtoId ?? `v${v.produtoVarianteId}`;
    if (!byProduct.has(key)) byProduct.set(key, []);
    byProduct.get(key).push(v);
  }
  return [...byProduct.values()].map((rows) => {
    const first = rows[0];
    const projected = rows.map(projectVariant);
    return {
      productId: first.produtoId ?? null,
      name: text(first.nomeProdutoPai) || text(first.nome),
      brand: text(first.fabricante),
      url: text(first.urlProduto),
      image: text(first.urlImagem),
      available: projected.some((p) => p.stock.available === true),
      variants: projected.slice(0, VARIANT_LIMIT),
      moreVariants: Math.max(0, projected.length - VARIANT_LIMIT),
    };
  });
}

/** Shown to shoppers: valid and displayed on the site. */
const visible = (v) => v.valido !== false && v.exibirSite !== false;

async function variantBySku(sku) {
  try {
    const v = await wakeGet(`/produtos/${pathSegment(sku)}`, {
      tipoIdentificador: "Sku",
      camposAdicionais: "Estoque",
    });
    return v && typeof v === "object" && visible(v) ? v : null;
  } catch (err) {
    if (err instanceof WakeApiError && err.notFound) return null;
    throw err;
  }
}

/** Scan the valid catalog for variants whose name, product name, brand or SKU contains every word. */
async function scanByName(query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const matches = [];
  let scanned = 0;
  let total = null;
  let hasMore = false;
  let cursor;
  while (scanned < SCAN_LIMIT) {
    const { data, headers } = await wakeGetWithHeaders("/produtos", {
      somenteValidos: "true",
      quantidadeRegistros: PAGE_SIZE,
      camposAdicionais: "Estoque",
      produtoVarianteIdDe: cursor,
    });
    const rows = Array.isArray(data) ? data : [];
    scanned += rows.length;
    const count = Number(headers.get("x-total-count"));
    if (Number.isFinite(count) && count > 0) total = count;
    for (const v of rows) {
      if (!visible(v)) continue;
      const haystack = fold(`${v.nome || ""} ${v.nomeProdutoPai || ""} ${v.fabricante || ""} ${v.sku || ""}`);
      if (words.every((w) => haystack.includes(w))) matches.push(v);
    }
    const next = headers.get("x-ultimo-produto-variante-id");
    hasMore = rows.length === PAGE_SIZE && headers.get("x-tem-proxima-pagina") !== "false" && Boolean(next);
    if (!hasMore) break;
    cursor = next;
  }
  return { matches, scanned, total, complete: !hasMore };
}

function registerProductTools(server) {
  server.registerTool(
    "wake_search_products",
    {
      description:
        "Find products by name or exact SKU and return price (selling price and, when on sale, " +
        "the list price, in BRL), stock (units available, pre-order), the product link and each " +
        'variant (size, colour) with its own SKU, price and stock. Use a short name, e.g. "tênis ' +
        'corrida", or the SKU.',
      inputSchema: {
        query: z.string().optional().describe('Product name words, e.g. "camiseta azul".'),
        sku: z.string().optional().describe('Exact SKU of the product or variant, e.g. "724683".'),
      },
      annotations: READ,
    },
    async (args) => {
      try {
        const sku = args.sku?.trim();
        const query = args.query?.trim();
        if (!sku && !query) throw toolError("BAD_INPUT", "Pass a product name (query) or a SKU.");

        let found;
        let note = null;
        if (sku) {
          const v = await variantBySku(sku);
          found = v ? [v] : [];
        } else {
          const { matches, scanned, total, complete } = await scanByName(query);
          found = matches;
          if (!complete) {
            note =
              `Searched the first ${scanned}${total > scanned ? ` of ${total}` : ""} catalog items by name ` +
              "(the Wake API has no name search). If the product is not listed, ask for its SKU or link.";
          }
        }
        if (!found.length) {
          throw toolError(
            "NOT_FOUND",
            `No product matches ${sku ? `SKU "${sku}"` : `"${query}"`}. ` +
              (note || "Try fewer or different words, or ask the customer for the product link or SKU."),
          );
        }
        const products = groupProducts(found);
        return ok({
          count: products.length,
          products: products.slice(0, PRODUCT_LIMIT),
          more:
            products.length > PRODUCT_LIMIT
              ? `${products.length - PRODUCT_LIMIT} more matching products not shown; ask the customer to be more specific.`
              : null,
          note,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerProductTools, stockOf, projectVariant, groupProducts };
