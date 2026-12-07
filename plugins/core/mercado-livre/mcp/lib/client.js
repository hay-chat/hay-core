/**
 * Mercado Livre REST client (native `fetch`, no SDK dependency).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   MERCADOLIVRE_ACCESS_TOKEN   the seller's OAuth access token
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; MlApiError
 * also keeps the HTTP `status` and Mercado Livre's own error text so a tool
 * can turn a known refusal (a blocked conversation, an answered question)
 * into a precise instruction.
 *
 * Replay policy: 429 was never processed, so any method may retry (after
 * Retry-After, capped). A transport error, timeout or 5xx may have been
 * applied (an answer or message posted twice), so only GETs are replayed.
 *
 * @see https://developers.mercadolivre.com.br/pt-br/autenticacao-e-autorizacao
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_HOST = "https://api.mercadolibre.com";
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function accessToken() {
  const token = (process.env.MERCADOLIVRE_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError(
      "AUTH_FAILED",
      "Mercado Livre is not connected. Connect it again from the plugin page.",
    );
  }
  return token;
}

/** Mercado Livre's error text: `message`, `error` and any `cause[].description`. */
function providerMessage(rawBody) {
  if (!rawBody) return "";
  try {
    const parsed = JSON.parse(rawBody);
    const causes = Array.isArray(parsed?.cause)
      ? parsed.cause.map((c) => (typeof c === "string" ? c : c?.description || c?.message))
      : [];
    const parts = [parsed?.message, parsed?.error, parsed?.code, ...causes].filter(
      (p) => typeof p === "string" && p,
    );
    return [...new Set(parts)].join(" — ").slice(0, 400);
  } catch {
    return rawBody.slice(0, 400);
  }
}

class MlApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    const text = providerMessage(rawBody);
    const message =
      status === 401
        ? "Mercado Livre rejected the connection (the access token expired or was revoked). " +
          "Try again in a few minutes; if it keeps failing, reconnect Mercado Livre on the plugin page."
        : `Mercado Livre ${method} ${path} failed: HTTP ${status}${text ? `: ${text}` : ""}`;
    super(codeForHttpStatus(status, { idempotent: method === "GET" }), message, {
      details: { method, path, status },
    });
    this.name = "MlApiError";
    this.status = status;
    this.providerText = text;
  }
}

function retryAfterMs(response, attempt) {
  const header = Number(response.headers?.get?.("retry-after"));
  if (Number.isFinite(header) && header > 0) return Math.min(header * 1000, MAX_RETRY_AFTER_MS);
  return attempt * 500;
}

/**
 * Call the API.
 *
 * @param {string} method
 * @param {string} path - e.g. "/orders/2000003508419013".
 * @param {{ query?: object, body?: object, headers?: object, withStatus?: boolean }} [options]
 * @returns {Promise<any>} the parsed JSON body, or `{ status, data }` with `withStatus`.
 */
async function mlApi(method, path, { query, body, headers: extra, withStatus } = {}) {
  const url = new URL(`${API_HOST}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "")
      url.searchParams.set(key, String(value));
  }
  const headers = {
    Authorization: `Bearer ${accessToken()}`,
    Accept: "application/json",
    ...extra,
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
          ? "Mercado Livre did not respond. Try again in a moment."
          : "Mercado Livre did not confirm whether this went through. Check before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (response.status >= 500 && idempotent);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(retryAfterMs(response, attempt));
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new MlApiError(method, path, response.status, text);
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return withStatus ? { status: response.status, data } : data;
  }
}

/** GET that answers null on 404 (an optional sub-resource such as /carrier or /delays). */
async function mlGetOptional(path, options) {
  try {
    return await mlApi("GET", path, options);
  } catch (err) {
    if (err instanceof MlApiError && err.status === 404) return null;
    throw err;
  }
}

module.exports = { mlApi, mlGetOptional, MlApiError, API_HOST };
