/**
 * Kiwify products: list (paginated) and one product's details, cached per
 * process (products change rarely and every lookup counts against 100 calls/minute).
 * @see https://docs.kiwify.com.br/api-reference/products/list.md
 * @see https://docs.kiwify.com.br/api-reference/products/single.md
 */

const { kwApi } = require("./client");
const { money } = require("./sales");

const PAGE_SIZE = 100;
const MAX_PAGES = 3;

const productCache = new Map();

async function getProduct(id) {
  if (!productCache.has(id)) {
    productCache.set(
      id,
      await kwApi("GET", `/products/${encodeURIComponent(id)}`, { scope: "products" }),
    );
  }
  return productCache.get(id);
}

/** Every product (up to MAX_PAGES pages). */
async function listProducts() {
  const products = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const res = await kwApi("GET", "/products", {
      scope: "products",
      query: { page_size: PAGE_SIZE, page_number: page },
    });
    const rows = Array.isArray(res?.data) ? res.data : [];
    products.push(...rows);
    const count = Number(res?.pagination?.count);
    const more = Number.isFinite(count) ? page * PAGE_SIZE < count : rows.length === PAGE_SIZE;
    if (!more || !rows.length) return { products, truncated: false };
  }
  return { products, truncated: true };
}

const PAYMENT_TYPE = { charge: "one_time", recurring: "subscription" };

function shapeProduct(p, details) {
  const shaped = {
    productId: p.id,
    name: p.name || null,
    status: p.status || null,
    type: p.type || null,
    payment: PAYMENT_TYPE[p.payment_type] || p.payment_type || null,
    price: p.price === null || p.price === undefined ? null : money(p.price),
    currency: p.currency || null,
  };
  if (!details) return shaped;
  const offers = (details.offers || [])
    .filter((o) => o.active !== false)
    .map((o) => ({ name: o.name || null, price: money(o.price), currency: o.currency || null }));
  const plans = (details.subscriptions || []).map((s) => ({
    name: s.name || null,
    frequency: s.frequency || null,
    price: money(s.price),
    currency: s.currency || null,
    trialDays: s.trial_days || 0,
  }));
  return {
    ...shaped,
    offers: offers.length ? offers : undefined,
    plans: plans.length ? plans : undefined,
  };
}

function resetProductCache() {
  productCache.clear();
}

module.exports = { getProduct, listProducts, shapeProduct, resetProductCache };
