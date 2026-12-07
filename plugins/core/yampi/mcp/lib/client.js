/**
 * Yampi REST client (native `fetch`, no axios).
 *
 * Docs: https://docs.yampi.com.br/api-reference/introduction
 *       https://docs.yampi.com.br/auth/auth-user-token
 *       https://docs.yampi.com.br/api-reference/rate-limit/introduction
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   YAMPI_ALIAS            the store alias (merchant alias), part of every path
 *   YAMPI_USER_TOKEN       `User-Token` header
 *   YAMPI_USER_SECRET_KEY  `User-Secret-Key` header
 *   YAMPI_RETRY_BASE_MS    backoff base (default 500; tests set it low)
 *
 * API facts encoded here so tools don't have to care:
 *  - Base URL is https://api.dooki.com.br/v2/{alias}; both headers are
 *    required on every request. Credentials are renewed by Yampi whenever the
 *    user changes their password, so a 401 usually means "paste new ones".
 *  - Single resources come back as `{ data: {...} }` (some specs say an array,
 *    so `unwrap` takes the first element of an array too); lists as
 *    `{ data: [...], meta: { pagination: { total, total_pages, ... } } }`.
 *  - Related objects arrive only with `include=a,b` and are nested as
 *    `{ data: ... }`.
 *  - GETs are cached for 30 minutes unless `skipCache=true` (order reads pass
 *    `fresh: true` so status and tracking are current).
 *  - Rate limits are fixed 1-minute windows per route and IP (orders 120/min
 *    reads, 30/min writes) → HTTP 429.
 *
 * Replay policy: a 429 was never processed, so any method may retry. A
 * transport error, timeout or 5xx may have been applied server-side (a
 * re-sent cancel or refund would run twice), so only GETs are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_HOST = "https://api.dooki.com.br";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryBaseMs() {
  const n = Number(process.env.YAMPI_RETRY_BASE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 500;
}

function credentials() {
  const alias = (process.env.YAMPI_ALIAS || "").trim();
  const token = (process.env.YAMPI_USER_TOKEN || "").trim();
  const secret = (process.env.YAMPI_USER_SECRET_KEY || "").trim();
  if (!alias || !token || !secret) {
    throw toolError(
      "INTERNAL",
      "The Yampi connection is not configured (missing store alias, User-Token or User-Secret-Key).",
    );
  }
  return { alias, token, secret };
}

class YampiApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      `Yampi API ${method} ${path} failed: HTTP ${status}: ${describe(status, rawBody)}`,
      { details: { method, path, status } },
    );
    this.name = "YampiApiError";
    this.status = status;
  }
}

function describe(status, rawBody) {
  if (status === 401) {
    return (
      "the User-Token / User-Secret-Key were rejected. Yampi renews them when the user's " +
      "password changes; paste the new ones from Perfil → Credenciais de API."
    );
  }
  if (status === 403) return "this Yampi user has no access to the store or the action.";
  if (status === 429) return "Yampi is rate limiting requests; try again in a minute.";
  if (!rawBody) return "(empty response body)";
  try {
    const parsed = JSON.parse(rawBody);
    const parts = [parsed?.message, parsed?.error]
      .filter((p) => typeof p === "string" && p)
      .join(" — ");
    // Validation errors: { errors: { field: ["msg"] } } (shape not documented; best effort).
    const errors = parsed?.errors ? JSON.stringify(parsed.errors).slice(0, 300) : "";
    return [parts, errors].filter(Boolean).join(" ") || rawBody.slice(0, 400);
  } catch {
    return rawBody.slice(0, 400);
  }
}

/**
 * Call the store API and return the parsed JSON body.
 *
 * @param {string} method
 * @param {string} path - Path under the store alias, e.g. "/orders/12".
 * @param {object} [options]
 * @param {object} [options.query] - Arrays are joined with commas.
 * @param {object} [options.body]
 * @param {boolean} [options.fresh] - Bypass Yampi's 30-minute GET cache.
 */
async function yampiApi(method, path, { query, body, fresh } = {}) {
  const { alias, token, secret } = credentials();
  const url = new URL(`${API_HOST}/v2/${encodeURIComponent(alias)}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  if (fresh && method === "GET") url.searchParams.set("skipCache", "true");

  const headers = {
    "User-Token": token,
    "User-Secret-Key": secret,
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
      if (method === "GET" && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * retryBaseMs());
        continue;
      }
      const idempotent = method === "GET";
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "The Yampi store did not respond. Try again in a moment."
          : "Yampi did not confirm whether this change went through. Check the order with yampi_get_order before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (response.status >= 500 && method === "GET");
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(Math.pow(2, attempt) * retryBaseMs());
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new YampiApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

/** A single resource: `{ data: {...} }` (or a one-element array) → the object. */
function unwrap(payload) {
  const data = payload?.data;
  if (Array.isArray(data)) return data[0] ?? null;
  return data ?? null;
}

/** A nested include: `{ data: x }` → x (arrays default to []). */
function rel(value, fallback = null) {
  if (value && typeof value === "object" && "data" in value) return value.data ?? fallback;
  return value ?? fallback;
}

/** List endpoint → `{ items, total, totalPages }` (totals null when meta is absent). */
async function yampiList(path, query, options = {}) {
  const payload = await yampiApi("GET", path, { query, ...options });
  const data = payload?.data;
  const pagination = payload?.meta?.pagination || {};
  return {
    items: Array.isArray(data) ? data : data ? [data] : [],
    total: Number.isFinite(pagination.total) ? pagination.total : null,
    totalPages: Number.isFinite(pagination.total_pages) ? pagination.total_pages : null,
  };
}

module.exports = { yampiApi, yampiList, unwrap, rel, YampiApiError, API_HOST };
