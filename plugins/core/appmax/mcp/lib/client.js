/**
 * Appmax API client (native `fetch`, no SDK dependency).
 *
 * Auth: OAuth2 client credentials with the store's merchant credentials.
 *   POST {auth}/oauth2/token  (form-urlencoded: grant_type=client_credentials,
 *        client_id, client_secret) → { access_token, token_type, expires_in: 3600 }
 *   every call: Authorization: Bearer <token>, base {api}/v1/…
 * There is no refresh token: when the token expires (1 hour) the same request
 * is made again. The token is cached until a minute before `expires_in`, and
 * fetched again once if the API answers 401.
 * @see https://docs.appmax.com.br/api-reference/introduction
 * @see https://docs.appmax.com.br/guides/autenticacao
 * @see https://docs.appmax.com.br/guides/ambientes
 *
 * Responses use a `data` envelope; errors are `{ error: { message } }`,
 * `{ message, errors: { message: { field: [..] } } }` (422) or
 * `{ errors: { message } }`. Amounts on orders and refunds are in centavos.
 *
 * Rate limit: only GET /v1/orders/{id}, 100/minute per client_id, 429 with no
 * Retry-After header: back off 1s, 2s.
 * @see https://docs.appmax.com.br/guides/rate-limit
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials): APPMAX_CLIENT_ID, APPMAX_CLIENT_SECRET,
 * APPMAX_ENVIRONMENT ("production" | "sandbox").
 *
 * Replay policy: a 429 or a rejected token was never processed, so any method
 * may retry. A transport error, timeout or 5xx may have been applied (a
 * re-POSTed refund could run twice), so only GETs are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const HOSTS = {
  production: { auth: "https://auth.appmax.com.br", api: "https://api.appmax.com.br" },
  sandbox: { auth: "https://auth.sandboxappmax.com.br", api: "https://api.sandboxappmax.com.br" },
};
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;
/** Renew the token this long before Appmax says it expires. */
const TOKEN_MARGIN_MS = 60 * 1000;

/** Tests set `retryDelayMs` to 0. */
const settings = { retryDelayMs: 1000 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let cachedToken = null;

function hosts() {
  return process.env.APPMAX_ENVIRONMENT === "sandbox" ? HOSTS.sandbox : HOSTS.production;
}

function credentials() {
  const clientId = (process.env.APPMAX_CLIENT_ID || "").trim();
  const clientSecret = (process.env.APPMAX_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) {
    throw toolError(
      "AUTH_FAILED",
      "Appmax is not connected (missing Client ID or Client Secret). Reconnect it from the " +
        "plugin page.",
    );
  }
  return { clientId, clientSecret };
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The human part of an Appmax error body. */
function providerMessage(status, parsed, text) {
  const parts = [];
  if (typeof parsed?.error?.message === "string") parts.push(parsed.error.message);
  if (typeof parsed?.message === "string") parts.push(parsed.message);
  const errors = parsed?.errors;
  if (typeof errors?.message === "string") parts.push(errors.message);
  if (errors?.message && typeof errors.message === "object") {
    for (const [field, msgs] of Object.entries(errors.message)) {
      parts.push(`${field}: ${[].concat(msgs).join(", ")}`);
    }
  }
  if (parts.length) return `Appmax refused: ${parts.join("; ").slice(0, 400)}`;
  if (text) return `Appmax answered HTTP ${status}: ${text.slice(0, 300)}`;
  return `Appmax answered HTTP ${status} with no details.`;
}

class AppmaxApiError extends ToolError {
  constructor(method, path, status, parsed, text) {
    let message = providerMessage(status, parsed, text);
    if (status === 401) {
      message =
        "Appmax rejected the connection (the credentials were revoked or the secret was " +
        "regenerated). The plugin needs to be reconnected in Hay.chat.";
    } else if (status === 403) {
      message =
        "The Appmax credentials are not allowed to do this. The store team must check the " +
        "credentials' permissions with Appmax.";
    } else if (status === 429) {
      message = "Appmax is rate-limiting order lookups (100 per minute). Try again in a minute.";
    }
    super(codeForHttpStatus(status, { idempotent: method === "GET" }), message, {
      details: { method, path, status },
    });
    this.name = "AppmaxApiError";
    this.status = status;
  }
}

async function fetchToken() {
  const { clientId, clientSecret } = credentials();
  let response;
  try {
    response = await fetch(`${hosts().auth}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw toolError("PROVIDER_DOWN", "Appmax did not respond. Try again in a moment.", {
      details: { path: "/oauth2/token", cause: err?.message || String(err) },
    });
  }
  const text = await response.text();
  const parsed = parseJson(text);
  if (!response.ok || !parsed?.access_token) {
    if (response.status === 429 || response.status >= 500) {
      throw new AppmaxApiError("GET", "/oauth2/token", response.status, parsed, text);
    }
    throw toolError(
      "AUTH_FAILED",
      "Appmax rejected the Client ID or Client Secret. The plugin needs to be reconnected in " +
        "Hay.chat with valid merchant credentials.",
      { details: { path: "/oauth2/token", status: response.status } },
    );
  }
  const lifetimeMs = (Number(parsed.expires_in) || 3600) * 1000;
  cachedToken = {
    value: parsed.access_token,
    expiresAt: Date.now() + Math.max(lifetimeMs - TOKEN_MARGIN_MS, 0),
  };
  return cachedToken.value;
}

async function accessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  return fetchToken();
}

/**
 * Call the Appmax API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path - Path after the host, e.g. "/v1/orders/123".
 * @param {{ query?: object, body?: object }} [options]
 */
async function appmaxApi(method, path, { query, body } = {}) {
  const url = new URL(hosts().api + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  const idempotent = method === "GET";

  let attempt = 0;
  let refreshedToken = false;
  while (true) {
    const headers = {
      Authorization: `Bearer ${await accessToken()}`,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(settings.retryDelayMs * attempt);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Appmax did not respond. Try again in a moment."
          : "Appmax did not confirm whether this went through. Check the order with " +
              "appmax_get_order before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const text = await response.text();
    const parsed = parseJson(text);

    // An expired or replaced token was not processed: fetch a new one once.
    if (response.status === 401 && !refreshedToken) {
      refreshedToken = true;
      cachedToken = null;
      continue;
    }

    const retryable = response.status === 429 || (response.status >= 500 && idempotent);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      // No Retry-After from Appmax: exponential backoff (1s, 2s).
      await sleep(settings.retryDelayMs * Math.pow(2, attempt - 1));
      continue;
    }

    if (!response.ok) throw new AppmaxApiError(method, path, response.status, parsed, text);
    return parsed;
  }
}

function resetToken() {
  cachedToken = null;
}

module.exports = { appmaxApi, fetchToken, resetToken, settings, AppmaxApiError, HOSTS };
