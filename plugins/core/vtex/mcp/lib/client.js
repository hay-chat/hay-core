/**
 * VTEX REST client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   VTEX_BASE_URL    https://{account}.vtexcommercestable.com.br (or .myvtex.com)
 *   VTEX_APP_KEY     application key (X-VTEX-API-AppKey)
 *   VTEX_APP_TOKEN   application token (X-VTEX-API-AppToken)
 *
 * Auth: https://developers.vtex.com/docs/guides/api-authentication-using-api-keys
 * Endpoints and permissions: the official OpenAPI specs (github.com/vtex/openapi-schemas),
 * rendered at https://developers.vtex.com/docs/api-reference/orders-api and siblings.
 * Throttling: OMS Get order allows 6000 requests/minute per account; VTEX answers 429.
 *
 * Every failure is thrown as a ToolError (@hay/plugin-sdk/tool-errors). A 429
 * was never processed, so any method is retried; a timeout, network error or
 * 5xx may have been, so only GETs are retried and a write answers
 * OUTCOME_UNKNOWN instead of risking a double cancellation.
 */

const {
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 30000;
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const OUTCOME_UNKNOWN_MESSAGE =
  "VTEX did not confirm whether this change went through. Check the order with " +
  "vtex_get_order before trying again.";

function settings() {
  const baseUrl = (process.env.VTEX_BASE_URL || "").replace(/\/+$/, "");
  const appKey = process.env.VTEX_APP_KEY;
  const appToken = process.env.VTEX_APP_TOKEN;
  if (!baseUrl || !appKey || !appToken) {
    throw toolError(
      "INTERNAL",
      "The VTEX connection is not configured (missing account, app key or app token).",
    );
  }
  return { baseUrl, appKey, appToken };
}

/** VTEX error bodies: `{ error: { message } }` (OMS), `{ Message }` (Catalog), `{ message }`, or text. */
function providerMessage(text) {
  if (!text) return "";
  try {
    const body = JSON.parse(text);
    const msg = body?.error?.message ?? body?.Message ?? body?.message ?? body?.error;
    if (typeof msg === "string") return msg.slice(0, 300);
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}

function retryDelay(response, attempt) {
  const header = response?.headers?.get?.("retry-after");
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  return attempt * 500;
}

function httpFailure(status, text, idempotent) {
  const reason = providerMessage(text);
  const details = { status, ...(reason ? { reason } : {}) };
  const code = codeForHttpStatus(status, { idempotent });
  switch (code) {
    case "AUTH_FAILED":
      return toolError(
        code,
        "VTEX rejected the app key or app token. The store needs to update the VTEX connection " +
          "in Hay.chat.",
        { details },
      );
    case "SCOPE_MISSING":
      return toolError(
        code,
        "The VTEX app key is missing a License Manager permission this action needs. The store " +
          "needs to add it to the key's role (see the VTEX integration page in Hay.chat docs).",
        { details },
      );
    case "OUTCOME_UNKNOWN":
      return toolError(code, OUTCOME_UNKNOWN_MESSAGE, { details });
    case "PROVIDER_DOWN":
      return toolError(code, "VTEX is having problems. Try again in a moment.", { details });
    case "NOT_FOUND":
      return toolError(code, reason || "VTEX could not find that record.", { details });
    case "BAD_INPUT":
      return toolError(code, `VTEX rejected the request: ${reason || `HTTP ${status}`}`, {
        details,
      });
    default:
      return toolError(code, `VTEX returned HTTP ${status}${reason ? `: ${reason}` : ""}.`, {
        details,
      });
  }
}

/**
 * Call the VTEX API; returns the parsed JSON body (or null for an empty body).
 *
 * @param {"GET"|"POST"} method
 * @param {string} path - e.g. "/api/oms/pvt/orders/123-01"
 * @param {{ query?: Record<string, string|number|undefined>, body?: object, headers?: Record<string, string> }} [options]
 */
async function vtexApi(method, path, { query, body, headers: extraHeaders } = {}) {
  const { baseUrl, appKey, appToken } = settings();
  const url = new URL(baseUrl + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  const idempotent = method === "GET";
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-VTEX-API-AppKey": appKey,
    "X-VTEX-API-AppToken": appToken,
    ...extraHeaders,
  };

  for (let attempt = 1; ; attempt++) {
    const canRetry = attempt < MAX_ATTEMPTS;
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (idempotent && canRetry) {
        await sleep(attempt * 500);
        continue;
      }
      const code = codeForNetworkFailure({ idempotent });
      throw toolError(
        code,
        code === "OUTCOME_UNKNOWN"
          ? OUTCOME_UNKNOWN_MESSAGE
          : "VTEX did not respond. Try again in a moment.",
        { details: { cause: (err && err.message) || String(err) } },
      );
    }

    if (response.status === 429) {
      if (canRetry) {
        await sleep(retryDelay(response, attempt));
        continue;
      }
      throw toolError("RATE_LIMITED", "VTEX is limiting requests right now. Try again shortly.");
    }
    if (response.status >= 500 && idempotent && canRetry) {
      await sleep(attempt * 500);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw httpFailure(response.status, text, idempotent);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

module.exports = { vtexApi, providerMessage, OUTCOME_UNKNOWN_MESSAGE };
