/**
 * Olist ERP (Tiny) API v3 client, native `fetch`.
 *
 * Docs: https://api-docs.erp.olist.com (OpenAPI:
 * https://erp.olist.com/public-api/v3/swagger/swagger-mintlify.json).
 * Base URL from the spec's `servers`: https://api.tiny.com.br/public-api/v3.
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   OLIST_ERP_ACCESS_TOKEN  OAuth2 access token (4 h); the worker respawns this
 *                           server with the new token after core refreshes it.
 *
 * Rate limits are per ERP account, shared by every app, and depend on the plan
 * (30 to 140 reads a minute). A 429 is retried for any method, honouring
 * X-RateLimit-Reset (seconds) or Retry-After: the request was refused, not run.
 * Transport errors and 5xx are retried for GET only; a write that fails that way
 * may have been applied, so it is OUTCOME_UNKNOWN.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://api.tiny.com.br/public-api/v3";
const MAX_RETRIES = 3;
const MAX_WAIT_MS = 5000;
const DEFAULT_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function token() {
  const value = (process.env.OLIST_ERP_ACCESS_TOKEN || "").trim();
  if (!value) {
    throw toolError(
      "INTERNAL",
      "The Olist ERP connection is not configured (no access token). Connect Olist ERP again " +
        "in the plugin settings.",
    );
  }
  return value;
}

class OlistApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      providerMessage(status, rawBody),
      { details: { method, path, status } },
    );
    this.name = "OlistApiError";
    this.status = status;
    this.notFound = status === 404;
  }
}

/** The human part of an Olist error body: `{ mensagem, detalhes: [{ campo, mensagem }] }`. */
function providerMessage(status, rawBody) {
  if (status === 401) {
    return (
      "Olist ERP refused the request: the connection expired, or the ERP user who connected " +
      "Hay.chat has no access to this module. The merchant needs to check the app's permissions " +
      "in Olist ERP (Configurações → Aplicativos) and connect again."
    );
  }
  if (status === 403) {
    return (
      "The Olist ERP app is not allowed to do this. The merchant needs to give the app this " +
      "permission in Olist ERP (Configurações → Aplicativos), then connect again."
    );
  }
  if (status === 429) {
    return "Olist ERP is limiting requests for this account. Try again in a minute.";
  }
  if (!rawBody) return `Olist ERP answered HTTP ${status} with no details.`;
  try {
    const parsed = JSON.parse(rawBody);
    const details = Array.isArray(parsed?.detalhes) ? parsed.detalhes : [];
    const parts = [
      parsed?.mensagem,
      ...details.map((d) => (d?.campo ? `${d.campo}: ${d.mensagem}` : d?.mensagem)),
    ]
      .filter((p) => typeof p === "string" && p)
      .filter((p, i, all) => all.indexOf(p) === i);
    if (parts.length) return `Olist ERP refused: ${parts.join(" — ")}`;
    return `Olist ERP answered HTTP ${status}.`;
  } catch {
    // An HTML error page says nothing useful to the agent.
    return `Olist ERP answered HTTP ${status}.`;
  }
}

/** Milliseconds to wait before retrying a 429. */
function rateLimitWait(response, attempt) {
  const seconds =
    Number(response.headers.get("x-ratelimit-reset")) ||
    Number(response.headers.get("retry-after"));
  return seconds > 0 ? Math.min(seconds * 1000, MAX_WAIT_MS) : Math.pow(2, attempt) * 400;
}

/**
 * Call the Olist ERP API and return the parsed JSON body (null for 204).
 *
 * @param {"GET"|"POST"|"PUT"} method
 * @param {string} path - Path beginning with "/", e.g. "/pedidos/123".
 * @param {{ query?: Record<string, unknown>, body?: unknown }} [options]
 */
async function olistApi(method, path, { query, body } = {}) {
  const idempotent = method === "GET";
  const headers = { Authorization: `Bearer ${token()}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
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
          ? "Olist ERP did not respond. Try again in a moment."
          : "Olist ERP did not answer the change. It may or may not have been saved: check the " +
              "record before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(
        response.status === 429 ? rateLimitWait(response, attempt) : Math.pow(2, attempt) * 400,
      );
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new OlistApiError(method, path, response.status, text);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw toolError("PROVIDER_DOWN", "Olist ERP returned a response that is not JSON.", {
        details: { method, path, status: response.status },
      });
    }
  }
}

/** GET that answers null instead of throwing when the record does not exist. */
async function olistGetOrNull(path, query) {
  try {
    return await olistApi("GET", path, { query });
  } catch (err) {
    if (err instanceof OlistApiError && err.notFound) return null;
    throw err;
  }
}

module.exports = { olistApi, olistGetOrNull, OlistApiError, BASE_URL };
