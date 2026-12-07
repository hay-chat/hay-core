/**
 * Asaas REST client (API v3, native `fetch`, no SDK dependency).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   ASAAS_API_KEY   the account's API key ($aact_prod_… or $aact_hmlg_…)
 *   ASAAS_SANDBOX   "true" to call the sandbox host instead of production
 *
 * Auth: the key goes in the `access_token` header. Accounts created since
 * 2024-06-13 also need a User-Agent naming the application. A GET must carry
 * no body (Asaas answers 403 otherwise). Errors come back as
 * `{ errors: [{ code, description }] }`.
 *
 * Replay policy: 429 was never processed, so any method may retry. A transport
 * error, timeout or 5xx may have been applied, and Asaas has no idempotency
 * header on payments or refunds, so only GETs are replayed here.
 *
 * Rate limits: 429 on an endpoint limit, the 25,000-requests-per-12-hours
 * quota or more than 50 concurrent GETs; `RateLimit-Reset` says when to retry.
 *
 * @see https://docs.asaas.com/docs/authentication-2
 * @see https://docs.asaas.com/docs/requests-blocked-due-to-missing-rate-limit-control
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const PRODUCTION_HOST = "https://api.asaas.com";
const SANDBOX_HOST = "https://api-sandbox.asaas.com";
const USER_AGENT = "asaas-support-connector/1.0";
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;
/** Never wait longer than this on a 429 before giving up with RATE_LIMITED. */
const MAX_RESET_WAIT_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isSandbox = () => String(process.env.ASAAS_SANDBOX || "").toLowerCase() === "true";
const apiHost = () => (isSandbox() ? SANDBOX_HOST : PRODUCTION_HOST);

function apiKey() {
  const key = (process.env.ASAAS_API_KEY || "").trim();
  if (!key) {
    throw toolError("AUTH_FAILED", "Asaas is not connected. Add the API key on the plugin page.");
  }
  return key;
}

class AsaasApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      `Asaas ${method} ${path} failed: HTTP ${status}: ${describe(status, rawBody)}`,
      { details: { method, path, status, errorCodes: errorCodes(rawBody) } },
    );
    this.name = "AsaasApiError";
    this.status = status;
  }
}

function parse(rawBody) {
  try {
    return rawBody ? JSON.parse(rawBody) : null;
  } catch {
    return null;
  }
}

function errorCodes(rawBody) {
  const errors = parse(rawBody)?.errors;
  return Array.isArray(errors) ? errors.map((e) => e?.code).filter(Boolean) : [];
}

function describe(status, rawBody) {
  if (status === 401) {
    return "the API key was rejected (wrong, revoked or from the other environment). Update the Asaas API key on the plugin page.";
  }
  if (status === 403) {
    return "the API key lacks the permission this action needs. Give the key that permission in Asaas.";
  }
  if (!rawBody) return "(empty response body)";
  const errors = parse(rawBody)?.errors;
  if (Array.isArray(errors) && errors.length) {
    return errors
      .map((e) => e?.description)
      .filter(Boolean)
      .join(" — ")
      .slice(0, 400);
  }
  return rawBody.slice(0, 400);
}

/** Milliseconds to wait on a 429: RateLimit-Reset (seconds) when present, else backoff. */
function retryDelay(response, attempt) {
  const reset = Number(response.headers?.get?.("RateLimit-Reset"));
  if (Number.isFinite(reset) && reset > 0) return reset * 1000;
  return attempt * 500;
}

/**
 * Call the API and return the JSON body.
 *
 * @param {string} method
 * @param {string} path - e.g. "/v3/payments/pay_123".
 * @param {{ query?: object, body?: object }} [options]
 */
async function asaasApi(method, path, { query, body } = {}) {
  const url = new URL(`${apiHost()}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "")
      url.searchParams.set(key, String(value));
  }
  const headers = {
    access_token: apiKey(),
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  const hasBody = method !== "GET" && body !== undefined;
  if (hasBody) headers["Content-Type"] = "application/json";

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: hasBody ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const idempotent = method === "GET";
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(attempt * 300);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Asaas did not respond. Try again in a moment."
          : "Asaas did not confirm whether this went through. Check the charge before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    if (response.status === 429 && attempt < MAX_RETRIES) {
      const wait = retryDelay(response, attempt + 1);
      if (wait <= MAX_RESET_WAIT_MS) {
        attempt += 1;
        await sleep(wait);
        continue;
      }
    }
    if (response.status >= 500 && method === "GET" && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(attempt * 500);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new AsaasApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

module.exports = { asaasApi, AsaasApiError, PRODUCTION_HOST, SANDBOX_HOST, USER_AGENT };
