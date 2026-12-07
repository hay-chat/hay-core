/**
 * Eduzz public API client (native `fetch`, no axios).
 *
 * Auth: OAuth2 client credentials with the producer's own app
 * (https://developers.eduzz.com/docs/api/app-token):
 *   POST https://accounts-api.eduzz.com/oauth/token
 *     JSON { grant_type: "client_credentials", client_id, client_secret } → { access_token, … }
 *   every call: Authorization: Bearer <token>, base https://api.eduzz.com
 * The token has no documented expiry, so it is cached until Eduzz rejects it
 * (401), then fetched again once. Eduzz keeps only one active token per app:
 * fetching a new one invalidates the previous one, which is why a rejected
 * token is not an error by itself.
 *
 * Errors (https://developers.eduzz.com/docs/api/response):
 *   { message, code, link, errors?: [{ field, message }] }
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials): EDUZZ_CLIENT_ID, EDUZZ_CLIENT_SECRET.
 *
 * Replay policy: a 429 or a rejected token was never processed, so any method
 * may retry. A transport error, timeout or 5xx may have been applied (a
 * re-POSTed cancellation), so only GETs are replayed. Sales and customers are
 * limited to 30 requests/minute.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_BASE = "https://api.eduzz.com";
const TOKEN_URL = "https://accounts-api.eduzz.com/oauth/token";
const MAX_RETRIES = 3;
const TIMEOUT_MS = 30000;

/** Tests set `retryDelayMs` to 0. */
const settings = { retryDelayMs: 400 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let cachedToken = null;

function credentials() {
  const clientId = (process.env.EDUZZ_CLIENT_ID || "").trim();
  const clientSecret = (process.env.EDUZZ_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) {
    throw toolError(
      "INTERNAL",
      "The Eduzz connection is not configured (missing client ID or client secret).",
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

/** The human part of an Eduzz error body. */
function providerMessage(status, parsed, text) {
  const fieldErrors = Array.isArray(parsed?.errors)
    ? parsed.errors
        .map((e) => [e?.field, e?.message].filter(Boolean).join(": "))
        .filter(Boolean)
    : [];
  const message = typeof parsed?.message === "string" && parsed.message ? parsed.message : null;
  if (message || fieldErrors.length) {
    return `Eduzz refused: ${[message, ...fieldErrors].filter(Boolean).join("; ")}`;
  }
  if (text) return `Eduzz answered HTTP ${status}: ${text.slice(0, 300)}`;
  return `Eduzz answered HTTP ${status} with no details.`;
}

class EduzzApiError extends ToolError {
  constructor(method, path, status, parsed, text, scope) {
    let code = codeForHttpStatus(status, { idempotent: method === "GET" });
    let message = providerMessage(status, parsed, text);
    if (status === 401) {
      message =
        "Eduzz rejected the connection (the app was deleted or its secret changed). " +
        "The plugin needs to be reconnected in Hay.chat.";
    } else if (status === 403) {
      message =
        `The Eduzz app is not allowed to do this${scope ? ` (it needs the "${scope}" scope)` : ""}. ` +
        "The account owner must add that scope to the app in console.eduzz.com and reconnect.";
    } else if (status === 429) {
      message = "Eduzz is rate-limiting requests (30 per minute for sales). Try again in a minute.";
    }
    super(code, message, {
      details: { method, path, status, eduzzCode: parsed?.code || undefined },
    });
    this.name = "EduzzApiError";
    this.status = status;
  }
}

async function fetchToken() {
  const { clientId, clientSecret } = credentials();
  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw toolError("PROVIDER_DOWN", "Eduzz did not respond. Try again in a moment.", {
      details: { path: "/oauth/token", cause: err?.message || String(err) },
    });
  }
  const text = await response.text();
  const parsed = parseJson(text);
  if (!response.ok || !parsed?.access_token) {
    if (response.status === 429 || response.status >= 500) {
      throw new EduzzApiError("GET", "/oauth/token", response.status, parsed, text);
    }
    throw toolError(
      "AUTH_FAILED",
      "Eduzz rejected the app credentials (client ID or client secret). The plugin needs to " +
        "be reconnected in Hay.chat with valid credentials.",
      { details: { path: "/oauth/token", status: response.status } },
    );
  }
  cachedToken = parsed.access_token;
  return cachedToken;
}

async function accessToken() {
  return cachedToken || fetchToken();
}

/**
 * Call the Eduzz API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path - Path after the host, e.g. "/myeduzz/v1/sales".
 * @param {{ query?: object, body?: object, scope?: string }} [options]
 *   scope: the app scope the call needs, named in a 403 message.
 */
async function eduzzApi(method, path, { query, body, scope } = {}) {
  const url = new URL(API_BASE + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }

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
      const idempotent = method === "GET";
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(settings.retryDelayMs * attempt);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Eduzz did not respond. Try again in a moment."
          : "Eduzz did not confirm whether this change went through. Check the subscription " +
              "with eduzz_get_subscription before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const text = await response.text();
    const parsed = parseJson(text);

    // A replaced or revoked token was not processed: fetch a new one once.
    if (response.status === 401 && !refreshedToken) {
      refreshedToken = true;
      cachedToken = null;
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
      throw new EduzzApiError(method, path, response.status, parsed, text, scope);
    }
    return parsed;
  }
}

function resetToken() {
  cachedToken = null;
}

module.exports = { eduzzApi, fetchToken, resetToken, settings, EduzzApiError, API_BASE, TOKEN_URL };
