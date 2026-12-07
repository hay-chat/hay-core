/**
 * Store information, read once per server process: the default currency
 * (catalog prices are in it) and the storefront URL (product links).
 *
 *   GET /v2/store
 *   https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/store-information/v2/get-store-information
 */

const { bcApi } = require("./client");

let cached = null;

/** @returns {Promise<{ name: string|null, currency: string|null, storefrontUrl: string|null }>} */
async function getStore() {
  if (!cached) {
    cached = bcApi("GET", "/v2/store")
      .then((s) => ({
        name: s?.name || null,
        currency: s?.currency || null,
        storefrontUrl: (s?.secure_url || "").replace(/\/+$/, "") || null,
      }))
      .catch((err) => {
        cached = null; // do not keep a failure
        throw err;
      });
  }
  return cached;
}

/** Tests only: forget the cached store. */
function resetStoreCache() {
  cached = null;
}

module.exports = { getStore, resetStoreCache };
