/**
 * Guesty Open API client (native `fetch`, no axios).
 *
 * Auth (https://open-api-docs.guesty.com/docs/authentication):
 *   every call: Authorization: Bearer <token>, base https://open-api.guesty.com/v1
 *   POST https://open-api.guesty.com/oauth2/token (form: grant_type=client_credentials,
 *   scope=open-api, client_id, client_secret) → { access_token, expires_in: 86400 }
 *
 * Guesty issues at most five tokens a day per client ID. The plugin worker
 * fetches the token, keeps it in plugin state and passes it here
 * (GUESTY_ACCESS_TOKEN, GUESTY_TOKEN_EXPIRES_AT). This server asks for a new
 * one only when that token has expired or Guesty rejects it, and at most once
 * an hour, so a misconfigured key cannot burn the daily quota.
 *
 * Rate limits (https://open-api-docs.guesty.com/docs/rate-limits): 15/s,
 * 120/min, 5,000/h per account; a 429 carries Retry-After.
 *
 * Replay policy: a 429 or a rejected token was never processed, so any method
 * may retry. A transport error, timeout or 5xx may have been applied (a
 * re-POSTed note or task), so only GETs are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const HOST = "https://open-api.guesty.com";
const BASE_URL = `${HOST}/v1`;
const TOKEN_URL = `${HOST}/oauth2/token`;
const MAX_RETRIES = 3;
const TIMEOUT_MS = 30000;
/** Treat the token as expired this long before Guesty's stated expiry. */
const EXPIRY_MARGIN_MS = 60 * 1000;
/** At most one token request per this interval from this process. */
const RENEW_INTERVAL_MS = 60 * 60 * 1000;

/** Tests set `retryDelayMs` to 0. */
const settings = { retryDelayMs: 400 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Token state of this process: seeded from env, replaced on renewal. */
let tokenCache = null;
let lastRenewalAt = 0;

function envToken() {
  const token = (process.env.GUESTY_ACCESS_TOKEN || "").trim();
  if (!token) return null;
  const expiresAt = Date.parse(process.env.GUESTY_TOKEN_EXPIRES_AT || "");
  return { token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Infinity };
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The human part of a Guesty error body ({ error: { message } } or { message }). */
function providerMessage(status, parsed, text) {
  const err = parsed && typeof parsed.error === "object" ? parsed.error : parsed;
  const message = [err?.message, err?.data && typeof err.data === "string" ? err.data : null]
    .filter((p) => typeof p === "string" && p)
    .join(": ");
  if (message) return `Guesty refused: ${message}`;
  if (text) return `Guesty answered HTTP ${status}: ${text.slice(0, 300)}`;
  return `Guesty answered HTTP ${status} with no details.`;
}

class GuestyApiError extends ToolError {
  constructor(method, path, status, parsed, text) {
    let code = codeForHttpStatus(status, { idempotent: method === "GET" });
    let message = providerMessage(status, parsed, text);
    if (status === 401) {
      code = "AUTH_FAILED";
      message =
        "Guesty rejected the connection (the OAuth application was deleted or its secret " +
        "changed). The plugin needs to be reconnected in Hay.chat.";
    } else if (status === 403) {
      message =
        "The Guesty OAuth application is not allowed to do this. The account admin must give " +
        "it Open API access to this feature (some, like accounting, are paid add-ons).";
    } else if (status === 429) {
      message = "Guesty is rate-limiting requests. Try again in a minute.";
    }
    super(code, message, { details: { method, path, status } });
    this.name = "GuestyApiError";
    this.status = status;
  }
}

async function renewToken() {
  const clientId = (process.env.GUESTY_CLIENT_ID || "").trim();
  const clientSecret = (process.env.GUESTY_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret || Date.now() - lastRenewalAt < RENEW_INTERVAL_MS) {
    throw toolError(
      "AUTH_FAILED",
      "Guesty rejected the access token and a new one cannot be requested right now. " +
        "The plugin needs to be reconnected in Hay.chat.",
    );
  }
  lastRenewalAt = Date.now();
  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: "open-api",
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw toolError("PROVIDER_DOWN", "Guesty did not respond. Try again in a moment.", {
      details: { path: "/oauth2/token", cause: err?.message || String(err) },
    });
  }
  const parsed = parseJson(await response.text());
  if (!response.ok || !parsed?.access_token) {
    if (response.status === 429) {
      throw toolError(
        "RATE_LIMITED",
        "Guesty's daily limit of five access tokens for this API key is used up. The " +
          "connection works again when a token slot frees up (within 24 hours); tell the guest " +
          "the team will follow up.",
        { details: { path: "/oauth2/token", status: 429 } },
      );
    }
    throw toolError(
      response.status >= 500 ? "PROVIDER_DOWN" : "AUTH_FAILED",
      response.status >= 500
        ? "Guesty did not respond. Try again in a moment."
        : "Guesty rejected the client ID or secret. The plugin needs to be reconnected in Hay.chat.",
      { details: { path: "/oauth2/token", status: response.status } },
    );
  }
  const seconds = Number(parsed.expires_in) > 0 ? Number(parsed.expires_in) : 86400;
  tokenCache = { token: parsed.access_token, expiresAt: Date.now() + seconds * 1000 };
  console.error("[guesty] access token renewed");
  return tokenCache.token;
}

async function accessToken() {
  if (!tokenCache) tokenCache = envToken();
  if (tokenCache && tokenCache.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return tokenCache.token;
  return renewToken();
}

/**
 * Call the Guesty Open API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path - Path after /v1, beginning with "/", e.g. "/listings".
 * @param {{ query?: object, body?: object }} [options]
 */
async function guestyApi(method, path, { query, body } = {}) {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }

  let attempt = 0;
  let renewed = false;
  while (true) {
    const headers = { Authorization: `Bearer ${await accessToken()}`, Accept: "application/json" };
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
          ? "Guesty did not respond. Try again in a moment."
          : "Guesty did not confirm whether this went through. Do not repeat it; tell the guest " +
              "the team will check, or look at the reservation in Guesty first.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const text = await response.text();
    const parsed = parseJson(text);

    // An expired or revoked token was not processed: get a new one once.
    if (response.status === 401 && !renewed) {
      renewed = true;
      tokenCache = { token: "", expiresAt: 0 };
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

    if (!response.ok) throw new GuestyApiError(method, path, response.status, parsed, text);
    return parsed;
  }
}

/** Tests: forget the token state so the env is read again. */
function resetToken() {
  tokenCache = null;
  lastRenewalAt = 0;
}

module.exports = { guestyApi, resetToken, settings, GuestyApiError, BASE_URL, TOKEN_URL };
