/**
 * PagBank Orders API client (API v4, native `fetch`, no SDK dependency).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   PAGBANK_TOKEN     the merchant's PagBank token (sent as Bearer)
 *   PAGBANK_SANDBOX   "true" to call sandbox.api.pagseguro.com instead of api.pagseguro.com
 * @see https://developer.pagbank.com.br/docs/ambientes-disponiveis
 *
 * Errors come back as `{ error_messages: [{ code, error?, description, parameter_name? }] }`
 * with HTTP 400/401/403/404/409. Some PagBank codes need their own mapping:
 *   40004 rate_limit (HTTP 400)                       → RATE_LIMITED, retried like a 429
 *   40005 idempotency_key_in_use (HTTP 409)           → OUTCOME_UNKNOWN (same refund in flight)
 *   40007 unabled_refund (already refunded / too much) → PRECONDITION
 *   40008 refund_temporarily_unavailable              → PROVIDER_DOWN, retryable, not applied
 * @see https://developer.pagbank.com.br/reference/codigos-de-erro-order
 *
 * Replay policy: a 429 / rate_limit was never processed, so any method may
 * retry. A transport error, timeout or 5xx may have been applied (a re-sent
 * refund could run twice), so only GETs are replayed here.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const PRODUCTION_HOST = "https://api.pagseguro.com";
const SANDBOX_HOST = "https://sandbox.api.pagseguro.com";
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isSandbox = () => String(process.env.PAGBANK_SANDBOX || "").toLowerCase() === "true";
const apiHost = () => (isSandbox() ? SANDBOX_HOST : PRODUCTION_HOST);

function token() {
  const value = (process.env.PAGBANK_TOKEN || "").trim();
  if (!value) {
    throw toolError("AUTH_FAILED", "PagBank is not connected. Add the token on the plugin page.");
  }
  return value;
}

function parse(rawBody) {
  try {
    return rawBody ? JSON.parse(rawBody) : null;
  } catch {
    return null;
  }
}

/** PagBank error entries, `[]` when the body is not PagBank's error shape. */
function errorMessages(rawBody) {
  const list = parse(rawBody)?.error_messages;
  return Array.isArray(list) ? list.filter((e) => e && typeof e === "object") : [];
}

/** PagBank error codes ("40008") and names ("refund_temporarily_unavailable") in a body. */
function errorCodes(rawBody) {
  const out = [];
  for (const e of errorMessages(rawBody)) {
    for (const v of [e.code, e.error, e.description]) {
      if (typeof v === "string" || typeof v === "number") out.push(String(v));
    }
  }
  return out;
}

const hasCode = (codes, code, name) => codes.includes(code) || codes.includes(name);

function codeFor(method, status, codes) {
  if (hasCode(codes, "40004", "rate_limit")) return { code: "RATE_LIMITED" };
  if (hasCode(codes, "40008", "refund_temporarily_unavailable")) {
    return { code: "PROVIDER_DOWN", retryable: true };
  }
  if (hasCode(codes, "40005", "idempotency_key_in_use")) return { code: "OUTCOME_UNKNOWN" };
  if (hasCode(codes, "40007", "unabled_refund")) return { code: "PRECONDITION" };
  return { code: codeForHttpStatus(status, { idempotent: method === "GET" }) };
}

class PagBankApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    const codes = errorCodes(rawBody);
    const { code, retryable } = codeFor(method, status, codes);
    super(code, `PagBank ${method} ${path} failed: HTTP ${status}: ${describe(status, codes, rawBody)}`, {
      details: { method, path, status, errorCodes: codes },
      ...(retryable !== undefined ? { retryable } : {}),
    });
    this.name = "PagBankApiError";
    this.status = status;
    this.codes = codes;
  }
}

function describe(status, codes, rawBody) {
  if (status === 401) {
    return "the token was rejected (wrong, replaced or from the other environment). Update the PagBank token on the plugin page.";
  }
  if (status === 403) {
    return "the token does not have permission for this. Check the PagBank token on the plugin page.";
  }
  if (hasCode(codes, "40008", "refund_temporarily_unavailable")) {
    return "PagBank says refunds are temporarily unavailable; nothing was refunded. Try again in a few minutes.";
  }
  if (hasCode(codes, "40005", "idempotency_key_in_use")) {
    return "PagBank is already processing this same refund. Check the refund status before anything else.";
  }
  if (hasCode(codes, "40007", "unabled_refund")) {
    return "PagBank refused the refund: it was already refunded, or the amount is more than allowed.";
  }
  const parts = errorMessages(rawBody).map((e) =>
    [e.description, e.parameter_name ? `(${e.parameter_name})` : null].filter(Boolean).join(" "),
  );
  if (parts.length) return parts.join(" — ").slice(0, 400);
  return rawBody ? rawBody.slice(0, 400) : "(empty response body)";
}

/**
 * Call the API and return the JSON body.
 *
 * @param {string} method
 * @param {string} path - e.g. "/charges/CHAR_…".
 * @param {{ query?: object, body?: object, headers?: object }} [options]
 */
async function pagbankApi(method, path, { query, body, headers: extra } = {}) {
  const url = new URL(`${apiHost()}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "")
      url.searchParams.set(key, String(value));
  }
  const headers = { Authorization: `Bearer ${token()}`, Accept: "application/json", ...extra };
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
          ? "PagBank did not respond. Try again in a moment."
          : "PagBank did not confirm whether this went through. Check the refund status " +
              "before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const text = await response.text();
    const rateLimited =
      response.status === 429 || (response.status === 400 && hasCode(errorCodes(text), "40004", "rate_limit"));
    const retryable = rateLimited || (response.status >= 500 && method === "GET");
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(attempt * 500);
      continue;
    }

    if (!response.ok) throw new PagBankApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

module.exports = { pagbankApi, PagBankApiError, PRODUCTION_HOST, SANDBOX_HOST };
