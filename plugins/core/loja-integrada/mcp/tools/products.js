/**
 * Product tools: catalog answers for "do you have X?", "how much?", "is it in stock?".
 *
 *   loja_integrada_search_products   GET /v1/produto?sku= | ?ativo=true pages, matched by name here
 *   loja_integrada_get_product       GET /v1/produto/{id} (+ children for variants)
 *
 * The product detail carries price (preco_cheio / preco_promocional) and stock
 * (estoque_gerenciado / estoque_quantidade / estoque_situacao_*); the list does
 * not. The API has no name search, so a name query scans the active catalog
 * (up to SCAN_LIMIT products) and says so when the catalog is larger.
 */

const { z } = require("zod");
const { liApi, liList, idFromUri, LojaIntegradaApiError } = require("../lib/client");
const { ok, fail, toolError, money, plainText, fold, READ } = require("../lib/format");

const PAGE_SIZE = 50;
const SCAN_LIMIT = 200;
const DETAIL_LIMIT = 5;
const VARIANT_LIMIT = 20;

/**
 * Availability from the stock fields. When stock is managed, quantity > 0 is
 * in stock and situacao_sem_estoque decides what happens at zero (-1 =
 * unavailable, N = ships in N days). Unmanaged stock is always sellable.
 */
function availability(p) {
  const managed = Boolean(p.estoque_gerenciado);
  const quantity = managed ? Number(p.estoque_quantidade ?? 0) : null;
  const inStockDays = Number(p.estoque_situacao_em_estoque ?? 0);
  const outOfStockDays = Number(p.estoque_situacao_sem_estoque ?? 0);
  if (!managed) {
    return { managed, quantity, available: true, shipsInDays: inStockDays };
  }
  if (quantity > 0) return { managed, quantity, available: true, shipsInDays: inStockDays };
  if (outOfStockDays < 0) return { managed, quantity: 0, available: false, shipsInDays: null };
  return { managed, quantity: 0, available: true, shipsInDays: outOfStockDays };
}

function projectProduct(p) {
  const full = money(p.preco_cheio);
  const promo = money(p.preco_promocional);
  return {
    id: p.id,
    name: p.nome ?? null,
    sku: p.sku ?? null,
    type: p.tipo ?? null,
    active: p.ativo ?? null,
    url: p.url ?? null,
    price: {
      currency: "BRL",
      regular: full,
      promotional: promo,
      current: promo && Number(promo) > 0 ? promo : full,
      onRequest: Boolean(p.preco_sob_consulta),
    },
    stock: availability(p),
    image: p.imagem_principal?.media || p.imagem_principal?.grande || null,
  };
}

async function getProductDetail(id) {
  try {
    return await liApi("GET", `/v1/produto/${encodeURIComponent(id)}`, {
      query: { descricao_completa: 1 },
    });
  } catch (err) {
    if (err instanceof LojaIntegradaApiError && err.status === 404) {
      throw toolError(
        "NOT_FOUND",
        `No product with id ${id}. Search by name or SKU with loja_integrada_search_products.`,
      );
    }
    throw err;
  }
}

/** Products with this exact SKU (variants have their own SKU). */
async function productsBySku(sku) {
  const { items } = await liList("/v1/produto", { sku: sku.trim() });
  return items.filter((p) => !p.removido);
}

/** Scan the active catalog for products whose name or SKU contains every query word. */
async function scanByName(query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const matches = [];
  let scanned = 0;
  let total = null;
  for (let offset = 0; offset < SCAN_LIMIT; offset += PAGE_SIZE) {
    const page = await liList("/v1/produto", { ativo: "true", limit: PAGE_SIZE, offset });
    total = page.total;
    scanned += page.items.length;
    for (const p of page.items) {
      if (p.removido) continue;
      // Variant children usually have no name of their own; their parent is listed too.
      const haystack = fold(`${p.nome || ""} ${p.sku || ""}`);
      if (p.nome && words.every((w) => haystack.includes(w))) matches.push(p);
    }
    if (page.items.length === 0 || (total !== null && offset + PAGE_SIZE >= total)) break;
  }
  return { matches, scanned, total };
}

function registerProductTools(server) {
  server.registerTool(
    "loja_integrada_search_products",
    {
      description:
        "Find products by name or SKU and return price (regular and promotional, BRL), stock " +
        "(quantity, available, ships in N days) and the product link. Use a short name, e.g. " +
        '"casaco infantil", or the exact SKU.',
      inputSchema: {
        query: z.string().optional().describe('Product name words, e.g. "mochila cinza".'),
        sku: z.string().optional().describe('Exact SKU, e.g. "prod-009".'),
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
          found = await productsBySku(sku);
        } else {
          const { matches, scanned, total } = await scanByName(query);
          found = matches;
          if (total !== null && total > scanned) {
            note =
              `Searched the first ${scanned} of ${total} active products by name (the store API ` +
              "has no name search). If the product is not listed, ask for its SKU or link.";
          }
        }
        if (!found.length) {
          throw toolError(
            "NOT_FOUND",
            `No product matches ${sku ? `SKU "${sku}"` : `"${query}"`}. ` +
              (note || "Try fewer or different words, or ask the customer for the product link or SKU."),
          );
        }
        const details = await Promise.all(found.slice(0, DETAIL_LIMIT).map((p) => getProductDetail(p.id)));
        return ok({
          count: found.length,
          products: details.map(projectProduct),
          more:
            found.length > DETAIL_LIMIT
              ? `${found.length - DETAIL_LIMIT} more matches not shown; ask the customer to be more specific.`
              : null,
          note,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "loja_integrada_get_product",
    {
      description:
        "Get one product by id or SKU with description, price, stock and, for products with " +
        "variations (size, colour), each variant's SKU, price and stock.",
      inputSchema: {
        product_id: z.string().optional().describe("Product id from loja_integrada_search_products."),
        sku: z.string().optional().describe("Exact SKU of the product or of one variant."),
      },
      annotations: READ,
    },
    async (args) => {
      try {
        let id = args.product_id?.trim();
        if (!id && args.sku?.trim()) {
          const bySku = await productsBySku(args.sku);
          if (!bySku.length) {
            throw toolError("NOT_FOUND", `No product with SKU "${args.sku.trim()}". Search by name instead.`);
          }
          id = String(bySku[0].id);
        }
        if (!id) throw toolError("BAD_INPUT", "Pass product_id or sku.");

        let product = await getProductDetail(id);
        // A variant (atributo_opcao) points at its parent; show the parent with all variants.
        const parentId = idFromUri(product.pai);
        let selectedVariant = null;
        if (product.tipo === "atributo_opcao" && parentId) {
          selectedVariant = product.sku ?? null;
          product = await getProductDetail(parentId);
        }
        const childIds = (product.filhos || []).map(idFromUri).filter(Boolean);
        const children = await Promise.all(childIds.slice(0, VARIANT_LIMIT).map(getProductDetail));
        return ok({
          ...projectProduct(product),
          description: plainText(product.descricao_completa),
          selectedVariant,
          variants: children.filter((c) => !c.removido).map((c) => {
            const v = projectProduct(c);
            return { id: v.id, sku: v.sku, name: v.name, active: v.active, price: v.price, stock: v.stock };
          }),
          moreVariants: childIds.length > VARIANT_LIMIT ? childIds.length - VARIANT_LIMIT : 0,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerProductTools, availability, projectProduct };
