/**
 * Kiwify public API client (native `fetch`, no axios).
 *
 * Auth (https://docs.kiwify.com.br/api-reference/general.md,
 * https://docs.kiwify.com.br/api-reference/auth/oauth.md):
 *   POST /v1/oauth/token (form: client_id, client_secret) → { access_token, expires_in }
 *   every call: Authorization: Bearer <token> + x-kiwify-account-id: <account id>
 * The token is cached in memory until shortly before `expires_in`, and fetched
 * again once if Kiwify rejects it (it answers 400 { error: "auth_error" } or 401).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   KIWIFY_CLIENT_ID, KIWIFY_CLIENT_SECRET, KIWIFY_ACCOUNT_ID
 *
 * Replay policy: a 429 or a rejected token was never processed, so any method
 * may retry. A transport error, timeout or 5xx may have been applied (a
 * re-POSTed refund), so only GETs are replayed. Rate limit: 100 calls/minute.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://public-api.kiwify.com/v1";
const MAX_RETRIES = 3;
const TIMEOUT_MS = 30000;
/** Fetch a new token this long before Kiwify says it expires. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

/** Tests set `retryDelayMs` to 0. */
const settings = { retryDelayMs: 400 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let tokenCache = null;

function credentials() {
  const clientId = (process.env.KIWIFY_CLIENT_ID || "").trim();
  const clientSecret = (process.env.KIWIFY_CLIENT_SECRET || "").trim();
  const accountId = (process.env.KIWIFY_ACCOUNT_ID || "").trim();
  if (!clientId || !clientSecret || !accountId) {
    throw toolError(
      "INTERNAL",
      "The Kiwify connection is not configured (missing client ID, client secret or account ID).",
    );
  }
  return { clientId, clientSecret, accountId };
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const isAuthRejection = (status, parsed) =>
  status === 401 || (status === 400 && parsed?.error === "auth_error");

/** The human part of a Kiwify error body. */
function providerMessage(status, parsed, text) {
  const message = [parsed?.message, parsed?.error_description, parsed?.error]
    .filter((p) => typeof p === "string" && p)
    .shift();
  if (message) return `Kiwify refused: ${message}`;
  if (text) return `Kiwify answered HTTP ${status}: ${text.slice(0, 300)}`;
  return `Kiwify answered HTTP ${status} with no details.`;
}

class KiwifyApiError extends ToolError {
  constructor(method, path, status, parsed, text, scope) {
    let code = codeForHttpStatus(status, { idempotent: method === "GET" });
    let message = providerMessage(status, parsed, text);
    if (isAuthRejection(status, parsed)) {
      code = "AUTH_FAILED";
      message =
        "Kiwify rejected the connection (the API key was deleted or the account ID is wrong). " +
        "The plugin needs to be reconnected in Hay.chat.";
    } else if (status === 403) {
      message =
        `The Kiwify API key is not allowed to do this${scope ? ` (it needs the "${scope}" permission)` : ""}. ` +
        "The account owner must create an API key with that permission and reconnect.";
    } else if (status === 429) {
      message = "Kiwify is rate-limiting requests (100 per minute). Try again in a minute.";
    }
    super(code, message, { details: { method, path, status } });
    this.name = "KiwifyApiError";
    this.status = status;
  }
}

async function fetchToken() {
  const { clientId, clientSecret } = credentials();
  let response;
  try {
    response = await fetch(`${BASE_URL}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw toolError("PROVIDER_DOWN", "Kiwify did not respond. Try again in a moment.", {
      details: { path: "/oauth/token", cause: err?.message || String(err) },
    });
  }
  const text = await response.text();
  const parsed = parseJson(text);
  if (!response.ok || !parsed?.access_token) {
    if (response.status === 429 || response.status >= 500) {
      throw new KiwifyApiError("GET", "/oauth/token", response.status, parsed, text);
    }
    throw toolError(
      "AUTH_FAILED",
      "Kiwify rejected the API key (client ID or client secret). The plugin needs to be " +
        "reconnected in Hay.chat with a valid key.",
      { details: { path: "/oauth/token", status: response.status } },
    );
  }
  const seconds = Number(parsed.expires_in) > 0 ? Number(parsed.expires_in) : 86400;
  tokenCache = {
    token: parsed.access_token,
    expiresAt: Date.now() + seconds * 1000 - TOKEN_MARGIN_MS,
  };
  return tokenCache.token;
}

async function accessToken() {
  if (tokenCache && tokenCache.expiresAt > Date.now()) return tokenCache.token;
  return fetchToken();
}

/**
 * Call the Kiwify API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path - Path after /v1, beginning with "/", e.g. "/sales".
 * @param {{ query?: object, body?: object, scope?: string }} [options]
 *   scope: the API key permission the call needs, named in a 403 message.
 */
async function kwApi(method, path, { query, body, scope } = {}) {
  const { accountId } = credentials();
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }

  let attempt = 0;
  let refreshedToken = false;
  while (true) {
    const headers = {
      Authorization: `Bearer ${await accessToken()}`,
      "x-kiwify-account-id": accountId,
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
      const idempotent = method === "GET";
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(settings.retryDelayMs * attempt);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Kiwify did not respond. Try again in a moment."
          : "Kiwify did not confirm whether this change went through. Check the sale with " +
              "kiwify_get_sale before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const text = await response.text();
    const parsed = parseJson(text);

    // An expired or revoked token was not processed: fetch a new one once.
    if (isAuthRejection(response.status, parsed) && !refreshedToken) {
      refreshedToken = true;
      tokenCache = null;
      continue;
    }

    const retryable = response.status === 429 || (response.status >= 500 && method === "GET");
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      await sleep(
        response.status === 429 && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : settings.retryDelayMs * Math.pow(2, attempt - 1),
      );
      continue;
    }

    if (!response.ok) {
      throw new KiwifyApiError(method, path, response.status, parsed, text, scope);
    }
    return parsed;
  }
}

function resetToken() {
  tokenCache = null;
}

module.exports = { kwApi, fetchToken, resetToken, settings, KiwifyApiError, BASE_URL };
