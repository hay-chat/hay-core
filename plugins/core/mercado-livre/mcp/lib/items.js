/**
 * Listings (items). With the seller's own token, available_quantity is the
 * real stock (public calls only see ranges).
 *
 * @see https://developers.mercadolivre.com.br/pt-br/itens-e-buscas
 */

const { mlApi, mlGetOptional } = require("./client");
const { compact, money } = require("./format");

const MULTIGET_MAX = 20;

const ITEM_STATUS = {
  active: "active (on sale)",
  paused: "paused (not on sale)",
  closed: "closed (no longer on sale)",
  under_review: "under review by Mercado Livre",
  inactive: "inactive",
};

/** Items by id through the multiget endpoint, in the order asked; missing ones are skipped. */
async function getItems(ids) {
  const unique = [...new Set(ids.filter(Boolean))].slice(0, MULTIGET_MAX);
  if (!unique.length) return [];
  const rows = await mlApi("GET", "/items", { query: { ids: unique.join(",") } });
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.code === 200 && row.body)
    .map((row) => row.body);
}

async function getDescription(id) {
  const description = await mlGetOptional(`/items/${encodeURIComponent(id)}/description`);
  const text = description?.plain_text || "";
  return text.length > 1500 ? `${text.slice(0, 1500)}…` : text || null;
}

function attributeLines(attributes, limit) {
  return (attributes || [])
    .filter((a) => a?.name && a?.value_name)
    .slice(0, limit)
    .map((a) => `${a.name}: ${a.value_name}`);
}

/** A listing in the shape a reply needs. `full` adds attributes and variations. */
function summarizeItem(item, { full = false } = {}) {
  const shipping = item.shipping || {};
  const summary = compact({
    id: item.id,
    title: item.title,
    status: item.status,
    statusText: ITEM_STATUS[item.status] || item.status,
    subStatus: item.sub_status,
    price: money(item.price, item.currency_id),
    originalPrice: item.original_price ? money(item.original_price, item.currency_id) : null,
    availableQuantity: item.available_quantity,
    soldQuantity: item.sold_quantity,
    condition: item.condition,
    freeShipping: typeof shipping.free_shipping === "boolean" ? shipping.free_shipping : null,
    fulfillment: shipping.logistic_type === "fulfillment" || null,
    warranty: item.warranty,
    sku:
      item.seller_custom_field ||
      (item.attributes || []).find((a) => a.id === "SELLER_SKU")?.value_name ||
      null,
    link: item.permalink,
  });
  if (!full) return summary;
  return compact({
    ...summary,
    attributes: attributeLines(item.attributes, 20),
    variations: (item.variations || []).slice(0, 30).map((v) =>
      compact({
        id: v.id ? String(v.id) : null,
        options: (v.attribute_combinations || [])
          .map((a) => `${a.name}: ${a.value_name}`)
          .join(", "),
        price: money(v.price, item.currency_id),
        availableQuantity: v.available_quantity,
        soldQuantity: v.sold_quantity,
      }),
    ),
  });
}

module.exports = { getItems, getDescription, summarizeItem, ITEM_STATUS, MULTIGET_MAX };
