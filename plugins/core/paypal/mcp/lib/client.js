/**
 * PayPal REST client (native `fetch`, no SDK dependency).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET   the business's own REST app
 *   PAYPAL_SANDBOX                            "true" → api-m.sandbox.paypal.com
 *
 * Auth: OAuth 2.0 client credentials. POST /v1/oauth2/token with Basic
 * client_id:client_secret and grant_type=client_credentials returns a bearer
 * token with `expires_in` seconds; it is cached until a minute before expiry,
 * and fetched again once if the API answers 401 (revoked or rotated).
 * @see https://developer.paypal.com/api/rest/authentication/
 *
 * Errors come back as `{ name, message, debug_id, details: [{ issue, description }] }`.
 * @see https://developer.paypal.com/api/rest/responses/
 *
 * Replay policy: 429 was never processed, so any method may retry. A transport
 * error, timeout or 5xx may have been applied, so only GETs are replayed here;
 * writes carry their own PayPal-Request-Id where the API supports it.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const PRODUCTION_HOST = "https://api-m.paypal.com";
const SANDBOX_HOST = "https://api-m.sandbox.paypal.com";
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;
/** Never wait longer than this on a 429 before giving up with RATE_LIMITED. */
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isSandbox = () => String(process.env.PAYPAL_SANDBOX || "").toLowerCase() === "true";
const apiHost = () => (isSandbox() ? SANDBOX_HOST : PRODUCTION_HOST);

/** @type {{ key: string, token: string, expiresAt: number } | null} */
let cachedToken = null;

function credentials() {
  const id = (process.env.PAYPAL_CLIENT_ID || "").trim();
  const secret = (process.env.PAYPAL_CLIENT_SECRET || "").trim();
  if (!id || !secret) {
    throw toolError(
      "AUTH_FAILED",
      "PayPal is not connected. Add the app's client ID and secret on the plugin page.",
    );
  }
  return { id, secret };
}

class PayPalApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    const parsed = parseError(rawBody);
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      `PayPal ${method} ${path} failed: HTTP ${status}: ${describe(status, parsed, rawBody)}`,
      { details: { method, path, status, issues: parsed.issues, debugId: parsed.debugId } },
    );
    this.name = "PayPalApiError";
    this.status = status;
    this.issues = parsed.issues;
  }
}

function parseError(rawBody) {
  try {
    const body = JSON.parse(rawBody);
    const details = Array.isArray(body?.details) ? body.details : [];
    return {
      name: typeof body?.name === "string" ? body.name : null,
      message: typeof body?.message === "string" ? body.message : null,
      issues: details.map((d) => d?.issue).filter((i) => typeof i === "string"),
      descriptions: details.map((d) => d?.description).filter((d) => typeof d === "string"),
      debugId: typeof body?.debug_id === "string" ? body.debug_id : null,
      oauth: typeof body?.error_description === "string" ? body.error_description : null,
    };
  } catch {
    return { name: null, message: null, issues: [], descriptions: [], debugId: null, oauth: null };
  }
}

function describe(status, parsed, rawBody) {
  if (status === 401) {
    return "PayPal rejected the app credentials (wrong, rotated or for the other environment). Update them on the plugin page.";
  }
  if (status === 403) {
    return (
      "the PayPal app is not allowed to do this. In the developer dashboard, open the app and " +
      "turn on the feature it needs (e.g. Transaction search, Invoicing, Customer disputes)."
    );
  }
  const parts = [parsed.message || parsed.oauth, ...parsed.descriptions].filter(Boolean);
  if (parts.length) return parts.join(" — ").slice(0, 400);
  return rawBody ? rawBody.slice(0, 200) : "(empty response body)";
}

async function accessToken({ force = false } = {}) {
  const { id, secret } = credentials();
  const key = `${apiHost()}|${id}`;
  if (!force && cachedToken && cachedToken.key === key && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token;
  }
  let response;
  try {
    response = await fetch(`${apiHost()}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw toolError("PROVIDER_DOWN", "PayPal did not respond. Try again in a moment.", {
      details: { cause: err?.message || String(err) },
    });
  }
  const text = await response.text();
  if (!response.ok) throw new PayPalApiError("POST", "/v1/oauth2/token", response.status, text);
  const body = JSON.parse(text);
  const ttl = Math.max(60, Number(body.expires_in) || 0) * 1000;
  cachedToken = { key, token: body.access_token, expiresAt: Date.now() + ttl - 60000 };
  return cachedToken.token;
}

function retryAfterMs(response, attempt) {
  const header = Number(response.headers?.get?.("retry-after"));
  const wait = Number.isFinite(header) && header > 0 ? header * 1000 : attempt * 500;
  return Math.min(wait, MAX_RETRY_AFTER_MS);
}

/**
 * Call the API and return the JSON body (null for an empty body).
 *
 * @param {string} method
 * @param {string} path - e.g. "/v2/payments/captures/2GG279541U471931P".
 * @param {{ query?: object, body?: object, headers?: object }} [options]
 */
async function paypalApi(method, path, { query, body, headers: extra } = {}) {
  const url = new URL(`${apiHost()}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const idempotent = method === "GET";
  let attempt = 0;
  let reauthorized = false;
  while (true) {
    const headers = {
      Authorization: `Bearer ${await accessToken()}`,
      Accept: "application/json",
      ...extra,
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
        await sleep(attempt * 300);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "PayPal did not respond. Try again in a moment."
          : "PayPal did not confirm whether this went through. Check the record before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    // A cached token PayPal no longer accepts: fetch a fresh one once. The
    // request was refused, so replaying it is safe for any method.
    if (response.status === 401 && !reauthorized) {
      reauthorized = true;
      await accessToken({ force: true });
      continue;
    }

    const retryable = response.status === 429 || (response.status >= 500 && idempotent);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(retryAfterMs(response, attempt));
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new PayPalApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

/** Forget the cached token (tests). */
function resetTokenCache() {
  cachedToken = null;
}

module.exports = { paypalApi, PayPalApiError, resetTokenCache, PRODUCTION_HOST, SANDBOX_HOST };
