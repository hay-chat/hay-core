/**
 * Bling API v3 client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require the
 * module without credentials):
 *   BLING_ACCESS_TOKEN     OAuth access token (core refreshes it; 6 h lifetime)
 *   BLING_MIN_INTERVAL_MS  optional spacing between requests (default 350; tests set 0)
 *
 * Limits (https://developer.bling.com.br/limites): 3 requests per second and
 * 120,000 per day per Bling account, across every integration on that account.
 * Past them Bling answers 429. An IP that makes 300 failing requests in 10 s is
 * blocked for 10 minutes. So requests from this server are spaced (one at a time,
 * at least BLING_MIN_INTERVAL_MS apart), a 429 is retried a few times with
 * backoff, and 5xx/network failures are retried for GETs only: a write that
 * failed that way may have been applied.
 *
 * Every API request carries `enable-jwt: 1` (https://developer.bling.com.br/migracao-jwt).
 * Error bodies are `{ error: { type, message, description, fields: [{ msg, element }] } }`.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://api.bling.com.br/Api/v3";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MIN_INTERVAL_MS = 350;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function minInterval() {
  const n = Number(process.env.BLING_MIN_INTERVAL_MS);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_INTERVAL_MS;
}

// One request at a time, spaced: Bling's 3 req/s limit is per account.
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

function requestHeaders(hasBody) {
  const token = (process.env.BLING_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError("INTERNAL", "The Bling connection is not configured (missing access token).");
  }
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "enable-jwt": "1",
    ...(hasBody ? { "Content-Type": "application/json" } : {}),
  };
}

class BlingApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(codeForHttpStatus(status, { idempotent: method === "GET" }), providerMessage(status, rawBody), {
      details: { path, status },
    });
    this.name = "BlingApiError";
    this.status = status;
    this.notFound = status === 404;
  }
}

/** The human part of a Bling error body. */
function providerMessage(status, rawBody) {
  if (status === 401) {
    return (
      "Bling rejected the access token (it expired or the app was removed from the Bling " +
      "account). Hay.chat renews the connection by itself: try again in a few minutes. If it " +
      "keeps failing, the merchant needs to connect Bling again in the plugin settings."
    );
  }
  if (status === 403) {
    return (
      "The Hay.chat app is not allowed to do this in the Bling account (a permission is " +
      "missing). The merchant needs to approve the app again with access to sales orders, " +
      "contacts, invoices, logistics and products."
    );
  }
  if (status === 429) {
    return "Bling is limiting requests for this account (3 per second). Try again in a minute.";
  }
  if (!rawBody) return `Bling answered HTTP ${status} with no details.`;
  try {
    const error = JSON.parse(rawBody)?.error || {};
    const fields = (Array.isArray(error.fields) ? error.fields : [])
      .map((f) => f?.msg)
      .filter((m) => typeof m === "string" && m);
    const parts = [error.message, error.description, ...fields]
      .filter((p) => typeof p === "string" && p)
      .filter((p, i, all) => all.indexOf(p) === i);
    if (parts.length) return `Bling refused: ${parts.join(" — ")}`;
    return `Bling answered HTTP ${status}.`;
  } catch {
    // An HTML error page says nothing useful to the agent.
    return `Bling answered HTTP ${status}.`;
  }
}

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

/**
 * Call the Bling API and return the parsed JSON body (null for an empty body).
 *
 * @param {"GET"|"PATCH"|"PUT"|"POST"} method
 * @param {string} path - beginning with "/", e.g. "/pedidos/vendas"
 * @param {{ query?: Record<string, unknown>, body?: unknown }} [options]
 */
async function blingApi(method, path, { query, body } = {}) {
  const idempotent = method === "GET";
  const headers = requestHeaders(body !== undefined);
  const url = buildUrl(path, query);
  const init = {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await throttled(() =>
        fetch(url, { ...init, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) }),
      );
    } catch (err) {
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Bling did not respond. Try again in a moment."
          : "Bling did not answer, so it is unknown whether the change was saved. Check the " +
              "record before trying again.",
        { details: { path, cause: err?.message || String(err) } },
      );
    }

    // A 429 was not processed, so it is safe to retry for any method.
    const retryable = response.status === 429 || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait =
        response.status === 429 && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : Math.pow(2, attempt) * 400;
      await sleep(wait);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new BlingApiError(method, path, response.status, text);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw toolError("PROVIDER_DOWN", "Bling returned a response that is not JSON.", {
        details: { path, status: response.status },
      });
    }
  }
}

/** GET that answers null instead of throwing when Bling says 404. */
async function blingGetOrNull(path, query) {
  try {
    return await blingApi("GET", path, { query });
  } catch (err) {
    if (err instanceof BlingApiError && err.notFound) return null;
    throw err;
  }
}

module.exports = { blingApi, blingGetOrNull, BlingApiError, BASE_URL };
