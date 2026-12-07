/**
 * Hotmart REST client (native `fetch`, no axios).
 *
 * Auth is OAuth2 client credentials, per producer account: the producer creates
 * a credential under Tools → Developer Credentials and gets a client_id, a
 * client_secret and a "Basic" token. We exchange them for a bearer token
 * (expires_in ≈ 48 h), cache it, and fetch a fresh one when it expires or the
 * API answers 401.
 * @see https://developers.hotmart.com/docs/en/start/app-auth/
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   HOTMART_CLIENT_ID, HOTMART_CLIENT_SECRET, HOTMART_BASIC_TOKEN
 *   HOTMART_SANDBOX  "true" → https://sandbox.hotmart.com (sandbox credential)
 *   @see https://developers.hotmart.com/docs/en/start/sandbox/
 *
 * Errors: `{ error, error_description }` bodies with standard HTTP codes.
 * @see https://developers.hotmart.com/docs/en/start/http-response-codes/
 * Rate limit: 500 calls/minute, 429 when exceeded (RateLimit-Reset header).
 * @see https://developers.hotmart.com/docs/en/start/rate-limit/
 *
 * Replay policy: 429 and 401 were never processed, so any method may retry
 * (401 after fetching a new token). A transport error, timeout or 5xx may have
 * been applied server-side (a refund or cancellation), so only GETs are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const TOKEN_URL = "https://api-sec-vlc.hotmart.com/security/oauth/token";
const PRODUCTION_URL = "https://developers.hotmart.com";
const SANDBOX_URL = "https://sandbox.hotmart.com";
const MAX_RETRIES = 3;
const TIMEOUT_MS = 30000;
/** Refresh the token this long before Hotmart says it expires. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const baseUrl = () => (process.env.HOTMART_SANDBOX === "true" ? SANDBOX_URL : PRODUCTION_URL);

/** The Basic token as the producer pasted it, with or without the "Basic " prefix. */
const basicToken = (raw) =>
  String(raw || "")
    .trim()
    .replace(/^basic\s+/i, "");

let cachedToken = null; // { token, expiresAt }
let pendingToken = null; // the in-flight request, shared by parallel calls

function credentials() {
  const clientId = (process.env.HOTMART_CLIENT_ID || "").trim();
  const clientSecret = (process.env.HOTMART_CLIENT_SECRET || "").trim();
  const basic = basicToken(process.env.HOTMART_BASIC_TOKEN);
  if (!clientId || !clientSecret || !basic) {
    throw toolError(
      "INTERNAL",
      "The Hotmart connection is not configured (missing client ID, client secret or Basic token).",
    );
  }
  return { clientId, clientSecret, basic };
}

/** A bearer token for the API, from the cache unless `force` or near expiry. */
async function accessToken({ force = false } = {}) {
  if (!force && cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.token;
  if (!pendingToken) {
    pendingToken = requestToken().finally(() => {
      pendingToken = null;
    });
  }
  return pendingToken;
}

async function requestToken() {
  const { clientId, clientSecret, basic } = credentials();
  const url = new URL(TOKEN_URL);
  url.searchParams.set("grant_type", "client_credentials");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("client_secret", clientSecret);

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Basic ${basic}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      // Asking for a token changes nothing, so it is safe to ask again.
      if (attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError("PROVIDER_DOWN", "Hotmart did not respond. Try again in a moment.", {
        details: { cause: err?.message || String(err) },
      });
    }
    if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(retryWait(response, attempt));
      continue;
    }
    const text = await response.text();
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw toolError(
        "AUTH_FAILED",
        "Hotmart rejected the credentials (client ID, client secret or Basic token). The " +
          "plugin needs to be reconnected in Hay with a valid Hotmart developer credential.",
        { details: { status: response.status } },
      );
    }
    if (!response.ok) throw new HotmartApiError("POST", "/security/oauth/token", response.status, text);
    const body = text ? JSON.parse(text) : {};
    if (!body.access_token) {
      throw toolError("PROVIDER_DOWN", "Hotmart returned no access token. Try again in a moment.");
    }
    const ttlMs = Number(body.expires_in) > 0 ? Number(body.expires_in) * 1000 : 60 * 60 * 1000;
    cachedToken = {
      token: body.access_token,
      expiresAt: Date.now() + Math.max(ttlMs - TOKEN_MARGIN_MS, 30 * 1000),
    };
    return cachedToken.token;
  }
}

function resetToken() {
  cachedToken = null;
  pendingToken = null;
}

class HotmartApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    const { error, description } = parseError(rawBody);
    super(codeForHttpStatus(status, { idempotent: method === "GET" }), providerMessage(status, error, description), {
      details: { method, path, status, ...(error ? { hotmartError: error } : {}) },
    });
    this.name = "HotmartApiError";
    this.status = status;
    /** Hotmart's machine error code, e.g. "refund_request_time_exceeded". */
    this.hotmartError = error;
  }
}

function parseError(rawBody) {
  if (!rawBody) return { error: null, description: null };
  try {
    const parsed = JSON.parse(rawBody);
    return {
      error: typeof parsed?.error === "string" ? parsed.error : null,
      description:
        typeof parsed?.error_description === "string"
          ? parsed.error_description
          : typeof parsed?.message === "string"
            ? parsed.message
            : null,
    };
  } catch {
    return { error: null, description: rawBody.slice(0, 300) };
  }
}

/** The human reason, so the agent can relay what Hotmart actually said. */
function providerMessage(status, error, description) {
  if (status === 401) {
    return "Hotmart rejected the access token. The plugin needs to be reconnected in Hay.";
  }
  if (status === 403) {
    return (
      "The Hotmart account connected to Hay is not allowed to do this (only the producer of the " +
      "product can). Hand the conversation to the team."
    );
  }
  if (status === 429) {
    return "Hotmart is rate-limiting requests right now. Wait a minute and try again.";
  }
  if (status >= 500) {
    return status === 502
      ? "Hotmart took too long to answer this search. Try again with a transaction code."
      : "Hotmart is having trouble right now. Try again in a moment.";
  }
  if (description) return `Hotmart refused: ${description}${error ? ` (${error})` : ""}`;
  return `Hotmart answered HTTP ${status}${error ? ` (${error})` : ""} with no details.`;
}

function retryWait(response, attempt) {
  const header = (name) => Number(response.headers?.get?.(name));
  const after = header("retry-after") || header("ratelimit-reset");
  if (response.status === 429 && after > 0) return Math.min(after * 1000, 5000);
  return Math.pow(2, attempt) * 400;
}

/**
 * Call the Hotmart API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path - Path beginning with "/", e.g. "/payments/api/v1/sales/history".
 * @param {{ query?: object, body?: object }} [options] - Array query values repeat the key.
 */
async function hmApi(method, path, { query, body } = {}) {
  const url = new URL(baseUrl() + path);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(v));
    }
  }

  let attempt = 0;
  let refreshedToken = false;
  while (true) {
    const token = await accessToken();
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const idempotent = method === "GET";
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Hotmart did not respond. Try again in a moment."
          : "Hotmart did not confirm whether this change went through. Look the purchase or " +
              "subscription up again before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    if (response.status === 401 && !refreshedToken) {
      refreshedToken = true;
      await accessToken({ force: true });
      continue;
    }
    const retryable = response.status === 429 || (response.status >= 500 && method === "GET");
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(retryWait(response, attempt));
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new HotmartApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

/** The array in a list response (`{ items: [...] }`) or a bare array. */
function itemsOf(response) {
  if (Array.isArray(response)) return response;
  if (response && Array.isArray(response.items)) return response.items;
  return [];
}

/**
 * Read up to `maxPages` pages of a paginated list, following
 * page_info.next_page_token. Returns `{ items, truncated }`.
 * @see https://developers.hotmart.com/docs/en/start/pagination/
 */
async function hmListAll(path, query = {}, { maxPages = 3, pageSize = 50 } = {}) {
  const items = [];
  let pageToken;
  for (let page = 0; page < maxPages; page += 1) {
    const res = await hmApi("GET", path, {
      query: { ...query, max_results: pageSize, page_token: pageToken },
    });
    items.push(...itemsOf(res));
    pageToken = res?.page_info?.next_page_token;
    if (!pageToken) return { items, truncated: false };
  }
  return { items, truncated: true };
}

module.exports = {
  hmApi,
  hmListAll,
  itemsOf,
  accessToken,
  resetToken,
  basicToken,
  HotmartApiError,
  TOKEN_URL,
  PRODUCTION_URL,
  SANDBOX_URL,
};
