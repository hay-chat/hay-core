/**
 * Iugu REST client (API v1, native `fetch`, no SDK dependency).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   IUGU_API_TOKEN   the account's API token (a live token, or a test token
 *                    for test mode; both use https://api.iugu.com)
 *
 * Auth: HTTP Basic with the token as the user and an empty password
 * (base64("<token>:")), the method Iugu recommends. Errors come back as
 * `{ errors: "Invoice Not Found" }` or `{ errors: { field: "message" } }`;
 * some lookups answer a missing record with 400 instead of 404
 * ("Customer Not Found"), which is mapped to NOT_FOUND here. Other 400/422s on
 * a write are Iugu's business rules and map to PROVIDER_REFUSED.
 *
 * Replay policy: 429 was never processed, so any method may retry. A transport
 * error, timeout or 5xx may have been applied, and Iugu has no idempotency
 * header, so only GETs are replayed.
 *
 * Iugu publishes no rate-limit numbers; a 429 is retried after Retry-After
 * (or a short backoff) and then reported as RATE_LIMITED.
 *
 * @see https://dev.iugu.com/reference/autenticação
 * @see https://dev.iugu.com/reference/erros
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_HOST = "https://api.iugu.com";
const USER_AGENT = "iugu-support-connector/1.0";
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;
/** Never wait longer than this on a 429 before giving up with RATE_LIMITED. */
const MAX_RETRY_WAIT_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function apiToken() {
  const token = (process.env.IUGU_API_TOKEN || "").trim();
  if (!token) {
    throw toolError("AUTH_FAILED", "Iugu is not connected. Add the API token on the plugin page.");
  }
  return token;
}

function basicAuth(token) {
  return `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
}

function parse(rawBody) {
  try {
    return rawBody ? JSON.parse(rawBody) : null;
  } catch {
    return null;
  }
}

/** Iugu's `errors` field as one readable string. */
function errorText(rawBody) {
  const errors = parse(rawBody)?.errors;
  if (typeof errors === "string") return errors;
  if (errors && typeof errors === "object") {
    return Object.entries(errors)
      .map(([field, msg]) => `${field}: ${Array.isArray(msg) ? msg.join(", ") : String(msg)}`)
      .join("; ");
  }
  return "";
}

const notFoundText = (text) => /not\s*found|não encontrad/i.test(text);

class IuguApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    const said = errorText(rawBody);
    // A 400/422 on a write is Iugu refusing a business rule ("Sem saldo disponível
    // para reembolso"), not a malformed call.
    const code =
      status === 400 && notFoundText(said)
        ? "NOT_FOUND"
        : (status === 400 || status === 422) && method !== "GET"
          ? "PROVIDER_REFUSED"
          : codeForHttpStatus(status, { idempotent: method === "GET" });
    super(
      code,
      `Iugu ${method} ${path} failed: HTTP ${status}: ${describe(status, said, rawBody)}`,
      {
        details: { method, path, status },
      },
    );
    this.name = "IuguApiError";
    this.status = status;
    this.iuguMessage = said;
  }
}

function describe(status, said, rawBody) {
  if (status === 401) {
    return "the API token was rejected (wrong, revoked or still waiting for an account admin's approval). Update the Iugu API token on the plugin page.";
  }
  if (status === 403) {
    return "the API token lacks the permission this action needs.";
  }
  if (said) return said.slice(0, 400);
  if (!rawBody) return "(empty response body)";
  return String(rawBody).slice(0, 200);
}

/** Milliseconds to wait on a 429: Retry-After (seconds) when present, else backoff. */
function retryDelay(response, attempt) {
  const after = Number(response.headers?.get?.("Retry-After"));
  if (Number.isFinite(after) && after > 0) return after * 1000;
  return attempt * 500;
}

/**
 * Call the API and return the JSON body.
 *
 * @param {string} method
 * @param {string} path - e.g. "/v1/invoices/ABC".
 * @param {{ query?: object, body?: object }} [options]
 */
async function iuguApi(method, path, { query, body } = {}) {
  const url = new URL(`${API_HOST}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "")
      url.searchParams.set(key, String(value));
  }
  const headers = {
    Authorization: basicAuth(apiToken()),
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  const hasBody = method !== "GET" && method !== "DELETE" && body !== undefined;
  if (hasBody) headers["Content-Type"] = "application/json";
  const idempotent = method === "GET";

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
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(attempt * 300);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Iugu did not respond. Try again in a moment."
          : "Iugu did not confirm whether this went through. Check the invoice or subscription before trying again.",
        { details: { method, path, cause: err?.name || "network error" } },
      );
    }

    if (response.status === 429 && attempt < MAX_RETRIES) {
      const wait = retryDelay(response, attempt + 1);
      if (wait <= MAX_RETRY_WAIT_MS) {
        attempt += 1;
        await sleep(wait);
        continue;
      }
    }
    if (response.status >= 500 && idempotent && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(attempt * 500);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new IuguApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

module.exports = { iuguApi, IuguApiError, API_HOST, USER_AGENT, basicAuth };
