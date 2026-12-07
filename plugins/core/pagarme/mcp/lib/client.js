/**
 * Pagar.me API v5 client (native `fetch`, no SDK dependency).
 *
 * Auth: HTTP Basic with the secret key as the user and an empty password.
 * Test and live keys use the same host; the key decides which.
 * @see https://docs.pagar.me/reference/autenticação-2
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   PAGARME_SECRET_KEY   the account's secret key (sk_… / sk_test_…)
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors (shared `code`
 * vocabulary); PagarmeApiError also keeps the HTTP `status`.
 *
 * Replay policy: 429 was never processed, so any method may retry. A transport
 * error, timeout or 5xx may have been applied (a re-sent refund could run
 * twice), so only GETs are replayed here.
 * @see https://docs.pagar.me/reference/erros-1
 * @see https://docs.pagar.me/reference/rate-limit
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_BASE = "https://api.pagar.me/core/v5";
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function authorization() {
  const key = (process.env.PAGARME_SECRET_KEY || "").trim();
  if (!key) {
    throw toolError(
      "AUTH_FAILED",
      "Pagar.me is not connected. Add the secret key again from the plugin page.",
    );
  }
  return `Basic ${Buffer.from(`${key}:`).toString("base64")}`;
}

class PagarmeApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      `Pagar.me ${method} ${path} failed: HTTP ${status}: ${describe(status, rawBody)}`,
      { details: { method, path, status } },
    );
    this.name = "PagarmeApiError";
    this.status = status;
  }
}

function describe(status, rawBody) {
  if (status === 401) {
    return "the secret key was rejected. Add the Pagar.me secret key again on the plugin page.";
  }
  if (status === 403) {
    return (
      "Pagar.me blocked the request (IP or domain allowlist on the account). The store team " +
      "must allow Hay.chat's servers in the Pagar.me dashboard."
    );
  }
  if (!rawBody) return "(empty response body)";
  try {
    const parsed = JSON.parse(rawBody);
    const fieldErrors =
      parsed?.errors && typeof parsed.errors === "object"
        ? Object.entries(parsed.errors).map(
            ([field, msgs]) => `${field}: ${[].concat(msgs).join(", ")}`,
          )
        : [];
    const parts = [parsed?.message, ...fieldErrors].filter((p) => typeof p === "string" && p);
    return parts.join(" — ").slice(0, 400) || rawBody.slice(0, 400);
  } catch {
    return rawBody.slice(0, 400);
  }
}

/**
 * Call the API and return the JSON body.
 *
 * @param {string} method
 * @param {string} path - e.g. "/charges/ch_123".
 * @param {{ query?: object, body?: object, headers?: object }} [options]
 */
async function pagarmeApi(method, path, { query, body, headers: extra } = {}) {
  const url = new URL(`${API_BASE}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "")
      url.searchParams.set(key, String(value));
  }
  const headers = { Authorization: authorization(), Accept: "application/json", ...extra };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let attempt = 0;
  while (true) {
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
        await sleep(attempt * 300);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Pagar.me did not respond. Try again in a moment."
          : "Pagar.me did not confirm whether this went through. Check the refund status " +
              "before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (response.status >= 500 && method === "GET");
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(attempt * 500);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new PagarmeApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

module.exports = { pagarmeApi, PagarmeApiError, API_BASE };
