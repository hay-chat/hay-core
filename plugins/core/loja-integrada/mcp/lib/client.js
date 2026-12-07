/**
 * Loja Integrada REST client (native `fetch`, no axios).
 *
 * API reference: https://api-docs.lojaintegrada.com.br/ (OpenAPI "API Loja Integrada v2",
 * served at https://api-docs.lojaintegrada.com.br/openapi/API-Loja-Integrada.json).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   LOJA_INTEGRADA_API_KEY   the store's "chave de API" (Configurações → Chave para API)
 *   LOJA_INTEGRADA_APP_KEY   the integrator's "chave de aplicação" (issued by Loja Integrada)
 *
 * API facts encoded here so tools don't have to care:
 *  - Auth is one header: `Authorization: chave_api <store key> aplicacao <application key>`.
 *  - The application key is IP-restricted: a request from an IP not registered with
 *    Loja Integrada is refused like a bad key.
 *  - Lists are Tastypie pages: `{ meta: { limit, offset, total_count, next }, objects }`;
 *    `limit` is capped at 50 on order search.
 *  - Throttling (429, with a scope code in the body): 100 req/min per store,
 *    3,000 req/min per application, 1,200 req/min per IP.
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors (shared `code`
 * vocabulary); LojaIntegradaApiError additionally keeps the HTTP `status`.
 *
 * Replay policy: 429 was never processed, so any method may retry. A transport
 * error, timeout or 5xx may have been applied server-side (a re-sent status
 * change would run twice), so only idempotent GETs are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_BASE = "https://api.awsli.com.br";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RATE_LIMIT_WAIT_MS = 10000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function credentials() {
  const apiKey = (process.env.LOJA_INTEGRADA_API_KEY || "").trim();
  const appKey = (process.env.LOJA_INTEGRADA_APP_KEY || "").trim();
  if (!apiKey || !appKey) {
    throw toolError(
      "INTERNAL",
      "The Loja Integrada connection is not configured (missing store API key or application key).",
    );
  }
  return { apiKey, appKey };
}

/** The Authorization header value for a store key + application key pair. */
function authorizationHeader(apiKey, appKey) {
  return `chave_api ${apiKey} aplicacao ${appKey}`;
}

class LojaIntegradaApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      `Loja Integrada API ${method} ${path} failed: HTTP ${status}: ${describe(status, rawBody)}`,
      { details: { method, path, status } },
    );
    this.name = "LojaIntegradaApiError";
    this.status = status;
  }
}

function describe(status, rawBody) {
  if (status === 401 || status === 403) {
    return (
      "the store API key or Hay.chat's application key was refused. The store key may have " +
      "been deleted in Configurações → Chave para API; reconnect the plugin with a new key."
    );
  }
  if (status === 429) {
    return "Loja Integrada is throttling requests (100 per minute per store). Try again in a minute.";
  }
  if (!rawBody) return "(empty response body)";
  try {
    const parsed = JSON.parse(rawBody);
    const parts = [parsed?.error_message, parsed?.mensagem, parsed?.message, parsed?.error]
      .filter((p) => typeof p === "string" && p)
      .join(" — ");
    if (parts) return parts;
    if (parsed && typeof parsed === "object") return JSON.stringify(parsed).slice(0, 400);
    return rawBody.slice(0, 400);
  } catch {
    return rawBody.slice(0, 400);
  }
}

/**
 * Call the Loja Integrada API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path - Path from the host, e.g. "/v1/pedido/165".
 * @param {object} [options]
 * @param {object} [options.query]
 * @param {object} [options.body]
 */
async function liApi(method, path, { query, body } = {}) {
  const { apiKey, appKey } = credentials();
  const url = new URL(API_BASE + path);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }

  const headers = {
    Authorization: authorizationHeader(apiKey, appKey),
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const idempotent = method === "GET";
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
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Loja Integrada did not respond. Try again in a moment."
          : "Loja Integrada did not confirm whether this change went through. Check the order before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (response.status >= 500 && idempotent);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait =
        response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, MAX_RATE_LIMIT_WAIT_MS)
          : Math.pow(2, attempt) * 500;
      console.error(`[loja-integrada] retry ${attempt}/${MAX_RETRIES} after HTTP ${response.status}`);
      await sleep(wait);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new LojaIntegradaApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

/** A Tastypie list page: `{ items, total }` (`total` null when the API omits it). */
async function liList(path, query) {
  const data = await liApi("GET", path, { query });
  const total = Number(data?.meta?.total_count);
  return {
    items: Array.isArray(data?.objects) ? data.objects : [],
    total: Number.isFinite(total) ? total : null,
  };
}

/** The trailing id of a Tastypie resource URI ("/api/v1/cliente/34220641" → "34220641"). */
function idFromUri(uri) {
  if (typeof uri !== "string") return null;
  const match = uri.split("?")[0].match(/\/(\d+)\/?$/);
  return match ? match[1] : null;
}

module.exports = {
  liApi,
  liList,
  idFromUri,
  authorizationHeader,
  LojaIntegradaApiError,
  API_BASE,
};
