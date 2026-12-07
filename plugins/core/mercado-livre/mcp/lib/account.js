/**
 * The connected seller (GET /users/me), fetched once per server process, and
 * public user nicknames (GET /users/{id}), cached.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/autenticacao-e-autorizacao
 */

const { mlApi } = require("./client");

let sellerPromise = null;
const nicknames = new Map();

/** @returns {Promise<{ id: string, nickname: string|null, siteId: string|null }>} */
function getSeller() {
  if (!sellerPromise) {
    sellerPromise = mlApi("GET", "/users/me")
      .then((me) => ({
        id: String(me.id),
        nickname: me.nickname || null,
        siteId: me.site_id || null,
      }))
      .catch((err) => {
        sellerPromise = null;
        throw err;
      });
  }
  return sellerPromise;
}

/** Public nickname of a Mercado Livre user, or null when it cannot be read. */
async function nicknameOf(userId) {
  const key = String(userId);
  if (nicknames.has(key)) return nicknames.get(key);
  const user = await mlApi("GET", `/users/${encodeURIComponent(key)}`);
  const nickname = user?.nickname || null;
  nicknames.set(key, nickname);
  return nickname;
}

/** Tests only: forget cached lookups between cases. */
function resetAccountCache() {
  sellerPromise = null;
  nicknames.clear();
}

module.exports = { getSeller, nicknameOf, resetAccountCache };
