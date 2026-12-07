/**
 * Listing lookup.
 *
 *   mercadolivre_get_item   /items/{id} | /users/{seller}/items/search?seller_sku= | ?q=
 *
 * Title search: the docs only show `q` on the Global Selling items search, so
 * results are always filtered by title here too; if `q` is ignored the tool
 * still answers correctly from the seller's newest listings.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/itens-e-buscas
 */

const { z } = require("zod");
const { mlApi } = require("../lib/client");
const { getSeller } = require("../lib/account");
const { getItems, getDescription, summarizeItem } = require("../lib/items");
const { ok, fail, toolError, compact, itemId, fold, READ } = require("../lib/format");

const MAX_RESULTS = 5;

function titleMatches(title, query) {
  const words = fold(query).split(/\s+/).filter((w) => w.length > 1);
  const target = fold(title);
  return words.length > 0 && words.every((w) => target.includes(w));
}

function registerItemTools(server) {
  server.registerTool(
    "mercadolivre_get_item",
    {
      description:
        "Look up the seller's Mercado Livre listing by id or link, SKU, or words of its title: " +
        "price, real stock (per variation), status (active, paused, closed), condition, free " +
        "shipping, Full, warranty, attributes and description. Up to 5 matches for a title search.",
      inputSchema: {
        item: z.string().optional().describe("Listing id (MLB1234567890) or its link."),
        sku: z.string().optional().describe("The seller's SKU."),
        query: z.string().optional().describe("Words of the listing title, e.g. 'camiseta preta'."),
      },
      annotations: READ,
    },
    async (args) => {
      try {
        let items = [];
        if (args.item) {
          const id = itemId(args.item);
          if (!id) {
            throw toolError("BAD_INPUT", `"${args.item}" is not a listing id or link (e.g. MLB1234567890).`);
          }
          items = await getItems([id]);
        } else if (args.sku || args.query) {
          const seller = await getSeller();
          const res = await mlApi("GET", `/users/${seller.id}/items/search`, {
            query: args.sku
              ? { seller_sku: args.sku.trim(), limit: 20 }
              : { q: args.query.trim(), limit: 50 },
          });
          const ids = res?.results || [];
          const found = [];
          for (let i = 0; i < ids.length && found.length < MAX_RESULTS; i += 20) {
            const batch = await getItems(ids.slice(i, i + 20));
            found.push(...(args.sku ? batch : batch.filter((it) => titleMatches(it.title, args.query))));
          }
          items = found.slice(0, MAX_RESULTS);
        } else {
          throw toolError("BAD_INPUT", "Give the listing id or link, a SKU, or words of the title.");
        }

        if (!items.length) {
          throw toolError(
            "NOT_FOUND",
            "No listing of this seller matches. Ask for the listing link, or try other title words.",
          );
        }
        const seller = await getSeller();
        const own = items.filter((it) => String(it.seller_id) === seller.id);
        if (!own.length) {
          throw toolError("NOT_FOUND", "That listing belongs to another seller, not this account.");
        }
        if (own.length === 1) {
          const description = await getDescription(own[0].id);
          return ok({ item: compact({ ...summarizeItem(own[0], { full: true }), description }) });
        }
        return ok({
          matches: own.map((it) => summarizeItem(it)),
          summary: `${own.length} listings match. Ask which one, or open one by id.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerItemTools, titleMatches };
