/**
 * BigCommerce REST client (native `fetch`, no axios).
 *
 * Docs: https://docs.bigcommerce.com/docs/start/authentication/api-accounts
 *       https://docs.bigcommerce.com/developer/docs/overview/api-fundamentals/rate-limits
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   BIGCOMMERCE_STORE_HASH      the store hash, part of every path
 *   BIGCOMMERCE_ACCESS_TOKEN    store-level API account token (`X-Auth-Token`)
 *   BIGCOMMERCE_RETRY_BASE_MS   backoff base (default 500; tests set it low)
 *
 * API facts encoded here so tools don't have to care:
 *  - Every request goes to the fixed host https://api.bigcommerce.com, path
 *    /stores/{store_hash}/v2/… or /v3/…. The store hash is validated strictly
 *    (lowercase letters and digits only) before it is put in a URL.
 *  - V3 answers `{ data, meta: { pagination } }`; V2 answers bare objects or
 *    arrays, and an empty V2 list may come back as 204 with no body.
 *  - 429 carries `X-Rate-Limit-Time-Reset-Ms`, the wait until the quota resets.
 *
 * Replay policy: a 429 was never processed, so any method may retry. A
 * transport error, timeout or 5xx may have been applied server-side (a
 * re-sent cancel or refund would run twice), so only idempotent requests
 * (GETs, and POSTs the caller marks idempotent such as refund quotes) are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_HOST = "https://api.bigcommerce.com";
const STORE_HASH_RE = /^[a-z0-9]{3,32}$/;
const MAX_RETRIES = 3;
const MAX_RATE_LIMIT_WAIT_MS = 15000;
const DEFAULT_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryBaseMs() {
  const n = Number(process.env.BIGCOMMERCE_RETRY_BASE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 500;
}

function credentials() {
  const storeHash = (process.env.BIGCOMMERCE_STORE_HASH || "").trim();
  const token = (process.env.BIGCOMMERCE_ACCESS_TOKEN || "").trim();
  if (!storeHash || !token) {
    throw toolError(
      "INTERNAL",
      "The BigCommerce connection is not configured (missing store hash or access token).",
    );
  }
  if (!STORE_HASH_RE.test(storeHash)) {
    throw toolError(
      "INTERNAL",
      "The configured BigCommerce store hash is not valid (lowercase letters and digits only).",
    );
  }
  return { storeHash, token };
}

class BigCommerceApiError extends ToolError {
  constructor(method, path, status, rawBody, idempotent) {
    super(
      codeForHttpStatus(status, { idempotent }),
      `BigCommerce API ${method} ${path} failed: HTTP ${status}: ${describe(status, rawBody)}`,
      { details: { method, path, status } },
    );
    this.name = "BigCommerceApiError";
    this.status = status;
  }
}

function describe(status, rawBody) {
  if (status === 401) {
    return (
      "the access token was rejected. The store owner must paste the token of a valid " +
      "store-level API account in the plugin settings."
    );
  }
  if (status === 403) {
    return "the API account lacks the OAuth scope for this action (scopes are listed in the setup guide).";
  }
  if (status === 429) return "BigCommerce is rate limiting requests; try again in a minute.";
  if (!rawBody) return "(empty response body)";
  try {
    const parsed = JSON.parse(rawBody);
    // V3: { status, title, detail?, errors? }. V2: [{ status, message }].
    if (Array.isArray(parsed)) {
      const msgs = parsed.map((e) => e && e.message).filter((m) => typeof m === "string" && m);
      if (msgs.length) return msgs.join(" — ").slice(0, 400);
    }
    const parts = [parsed?.title, parsed?.detail, parsed?.message]
      .filter((p) => typeof p === "string" && p)
      .join(" — ");
    const errors =
      parsed?.errors && typeof parsed.errors === "object"
        ? JSON.stringify(parsed.errors).slice(0, 300)
        : "";
    return [parts, errors].filter(Boolean).join(" ") || rawBody.slice(0, 400);
  } catch {
    return rawBody.slice(0, 400);
  }
}

function rateLimitWait(response, attempt) {
  const header = Number(response.headers.get("x-rate-limit-time-reset-ms"));
  if (Number.isFinite(header) && header > 0) return Math.min(header, MAX_RATE_LIMIT_WAIT_MS);
  return Math.pow(2, attempt) * retryBaseMs();
}

/**
 * Call the store API and return the parsed JSON body (null for an empty body).
 *
 * @param {string} method
 * @param {string} path - Versioned path under the store, e.g. "/v2/orders/100".
 * @param {object} [options]
 * @param {object} [options.query] - Arrays are joined with commas.
 * @param {object} [options.body]
 * @param {boolean} [options.idempotent] - Safe to replay after a 5xx or a
 *   network error. Defaults to true for GET, false otherwise.
 */
async function bcApi(method, path, { query, body, idempotent } = {}) {
  if (!/^\/v[23]\//.test(path)) throw toolError("INTERNAL", `Bad BigCommerce path ${path}`);
  const { storeHash, token } = credentials();
  const url = new URL(`${API_HOST}/stores/${storeHash}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  const replayable = idempotent ?? method === "GET";

  const headers = {
    "X-Auth-Token": token,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      if (replayable && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * retryBaseMs());
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent: replayable }),
        replayable
          ? "The BigCommerce store did not respond. Try again in a moment."
          : "BigCommerce did not confirm whether this change went through. Check the order with " +
              "bigcommerce_get_order before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    if (response.status === 429 && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(rateLimitWait(response, attempt));
      continue;
    }
    if (response.status >= 500 && replayable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(Math.pow(2, attempt) * retryBaseMs());
      continue;
    }

    const text = await response.text();
    if (!response.ok) {
      const err = new BigCommerceApiError(method, path, response.status, text, replayable);
      if (err.code === "OUTCOME_UNKNOWN") {
        err.message +=
          " The change may still have gone through: check with bigcommerce_get_order before retrying.";
      }
      throw err;
    }
    return text ? JSON.parse(text) : null;
  }
}

/** V3 single resource `{ data: {...} }` → the object. */
function unwrap(payload) {
  return payload && typeof payload === "object" && "data" in payload ? payload.data : payload;
}

/** V3 list → `{ items, total }` (total null when meta is absent). */
async function bcListV3(path, query) {
  const payload = await bcApi("GET", path, { query });
  const data = payload?.data;
  const total = payload?.meta?.pagination?.total;
  return { items: Array.isArray(data) ? data : [], total: Number.isFinite(total) ? total : null };
}

/** V2 list → array (204 / empty body → []). */
async function bcListV2(path, query) {
  const payload = await bcApi("GET", path, { query });
  return Array.isArray(payload) ? payload : [];
}

module.exports = {
  bcApi,
  bcListV2,
  bcListV3,
  unwrap,
  BigCommerceApiError,
  API_HOST,
  STORE_HASH_RE,
};
