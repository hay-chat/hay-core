/**
 * Conta Azul API client (native `fetch`), for the current public API at
 * https://api-v2.contaazul.com (the 2025 "nova API"; the legacy api.contaazul.com v1 is not used).
 *
 * Env (injected by the plugin worker, read at call time so tests can require the
 * module without credentials):
 *   CONTA_AZUL_ACCESS_TOKEN     OAuth access token (1 hour; the worker restarts this
 *                               server with the new one after core refreshes it)
 *   CONTA_AZUL_MIN_INTERVAL_MS  optional spacing between requests (default 110; tests set 0)
 *
 * Limits (https://developers.contaazul.com/commonmistakes): 600 requests per minute
 * and 10 per second per connected ERP account. A 429 always carries Retry-After.
 * So requests are spaced (one at a time, at least CONTA_AZUL_MIN_INTERVAL_MS apart),
 * a 429 is retried when Retry-After is short, and 5xx/network failures are retried
 * for GETs only (this server only reads, but the rule stays explicit).
 *
 * Error bodies (same page): `{ error: "message" }` from the routes,
 * `{ error: "invalid_token" | "too_many_requests", error_description }` from the
 * access check in front of them.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://api-v2.contaazul.com";
const MAX_RETRIES = 2;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MIN_INTERVAL_MS = 110;
/** Longer Retry-After waits are not slept through: the agent is told to try later. */
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function minInterval() {
  const n = Number(process.env.CONTA_AZUL_MIN_INTERVAL_MS);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_INTERVAL_MS;
}

// One request at a time, spaced: the 10 req/s limit is per connected account.
let queue = Promise.resolve();
let lastStartedAt = 0;
function throttled(fn) {
  const run = queue.then(async () => {
    const wait = lastStartedAt + minInterval() - Date.now();
    if (wait > 0) await sleep(wait);
    lastStartedAt = Date.now();
    return fn();
  });
  queue = run.catch(() => undefined);
  return run;
}

function requestHeaders() {
  const token = (process.env.CONTA_AZUL_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError("INTERNAL", "The Conta Azul connection is not configured (missing access token).");
  }
  return { Authorization: `Bearer ${token}`, Accept: "application/json" };
}

class ContaAzulApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(codeForHttpStatus(status, { idempotent: method === "GET" }), providerMessage(status, rawBody), {
      details: { path, status },
    });
    this.name = "ContaAzulApiError";
    this.status = status;
    this.notFound = status === 404;
  }
}

/** The human part of a Conta Azul error body. */
function providerMessage(status, rawBody) {
  if (status === 401) {
    return (
      "Conta Azul rejected the access token (it expired or the access was revoked). Hay.chat " +
      "renews the connection by itself: try again in a few minutes. If it keeps failing, the " +
      "business needs to connect Conta Azul again in the plugin settings."
    );
  }
  if (status === 403) {
    return (
      "Conta Azul did not allow this request: the user who connected the account has no " +
      "permission for it in the ERP. The business needs to connect again with an administrator user."
    );
  }
  if (status === 429) {
    return "Conta Azul is limiting requests for this account (600 per minute). Try again in a minute.";
  }
  if (!rawBody) return `Conta Azul answered HTTP ${status} with no details.`;
  try {
    const body = JSON.parse(rawBody);
    const parts = [body?.error_description, body?.error, body?.message]
      .filter((p) => typeof p === "string" && p.trim())
      .filter((p, i, all) => all.indexOf(p) === i);
    return parts.length ? `Conta Azul refused: ${parts[0]}` : `Conta Azul answered HTTP ${status}.`;
  } catch {
    // An HTML error page says nothing useful to the agent.
    return `Conta Azul answered HTTP ${status}.`;
  }
}

/** Arrays are sent by repeating the parameter (the docs accept that for every list filter). */
function buildUrl(path, query) {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

function retryAfterMs(response) {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

/**
 * GET a Conta Azul resource and return the parsed JSON body (null for an empty body).
 *
 * @param {string} path - beginning with "/", e.g. "/v1/pessoas"
 * @param {Record<string, unknown>} [query]
 */
async function caGet(path, query) {
  const headers = requestHeaders();
  const url = buildUrl(path, query);

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await throttled(() =>
        fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) }),
      );
    } catch (err) {
      if (attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(codeForNetworkFailure({ idempotent: true }), "Conta Azul did not respond. Try again in a moment.", {
        details: { path, cause: err?.message || String(err) },
      });
    }

    if (response.status === 429 && attempt < MAX_RETRIES) {
      const wait = retryAfterMs(response);
      if (wait === null || wait <= MAX_RETRY_AFTER_MS) {
        attempt += 1;
        await sleep(wait ?? Math.pow(2, attempt) * 400);
        continue;
      }
    }
    if (response.status >= 500 && response.status !== 501 && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(Math.pow(2, attempt) * 400);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new ContaAzulApiError("GET", path, response.status, text);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw toolError("PROVIDER_DOWN", "Conta Azul returned a response that is not JSON.", {
        details: { path, status: response.status },
      });
    }
  }
}

/** GET that answers null instead of throwing when Conta Azul says 404. */
async function caGetOrNull(path, query) {
  try {
    return await caGet(path, query);
  } catch (err) {
    if (err instanceof ContaAzulApiError && err.notFound) return null;
    throw err;
  }
}

module.exports = { caGet, caGetOrNull, ContaAzulApiError, BASE_URL };
