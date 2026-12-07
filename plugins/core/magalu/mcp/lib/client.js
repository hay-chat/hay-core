/**
 * Magalu marketplace REST client (native `fetch`, no SDK dependency).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   MAGALU_ACCESS_TOKEN   the seller's OAuth access token (ID Magalu)
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; MagaluApiError
 * also keeps the HTTP `status` and Magalu's own error text so a tool can turn
 * a known refusal (a closed ticket) into a precise instruction.
 *
 * Replay policy: 429 was never processed, so any method may retry (after
 * Retry-After, capped). A transport error, timeout or 5xx may have been
 * applied (a ticket reply posted twice), so only GETs are replayed.
 *
 * @see https://developers.magalu.com/docs/development-guide/error-structure
 * @see https://developers.magalu.com/docs/development-guide/return-code
 * @see https://developers.magalu.com/docs/development-guide/rate-limit
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_HOST = "https://api.magalu.com";
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function accessToken() {
  const token = (process.env.MAGALU_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError("AUTH_FAILED", "Magalu is not connected. Connect it again from the plugin page.");
  }
  return token;
}

/**
 * Magalu's error text. The documented shape is `{ slug, message, details[] }`;
 * validation errors may come as `{ detail: [{ msg }] }`.
 */
function providerMessage(rawBody) {
  if (!rawBody) return "";
  try {
    const parsed = JSON.parse(rawBody);
    const details = [
      ...(Array.isArray(parsed?.details) ? parsed.details : []),
      ...(Array.isArray(parsed?.detail) ? parsed.detail : []),
    ].map((d) => (typeof d === "string" ? d : d?.message || d?.msg));
    const parts = [parsed?.message, typeof parsed?.detail === "string" ? parsed.detail : null, ...details]
      .filter((p) => typeof p === "string" && p);
    return [...new Set(parts)].join(" — ").slice(0, 400);
  } catch {
    return rawBody.slice(0, 400);
  }
}

class MagaluApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    const text = providerMessage(rawBody);
    const message =
      status === 401
        ? "Magalu rejected the connection (the access token expired or was revoked). Try again " +
          "in a few minutes; if it keeps failing, reconnect Magalu on the plugin page."
        : status === 403
          ? "Magalu refused access to this data. The connection may be missing a permission: " +
            "reconnect Magalu on the plugin page and allow every permission asked."
          : status === 429
            ? "Magalu is rate-limiting requests for this store. Wait a minute and try again."
            : `Magalu ${method} ${path} failed: HTTP ${status}${text ? `: ${text}` : ""}`;
    super(codeForHttpStatus(status, { idempotent: method === "GET" }), message, {
      details: { method, path, status },
    });
    this.name = "MagaluApiError";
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
 * @param {string} path - e.g. "/seller/v1/orders/1234567890".
 * @param {{ query?: object, body?: object }} [options]
 * @returns {Promise<any>} the parsed JSON body (null when empty).
 */
async function magaluApi(method, path, { query, body } = {}) {
  const url = new URL(`${API_HOST}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const headers = { Authorization: `Bearer ${accessToken()}`, Accept: "application/json" };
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
        // Magalu asks clients not to follow 303s blindly; none of these calls expects one.
        redirect: "manual",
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
          ? "Magalu did not respond. Try again in a moment."
          : "Magalu did not confirm whether this went through. Check the ticket before trying again.",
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
    if (!response.ok) throw new MagaluApiError(method, path, response.status, text);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

/** True for "this record does not exist for this seller". */
function isMissing(err) {
  return err instanceof MagaluApiError && err.status === 404;
}

module.exports = { magaluApi, isMissing, MagaluApiError, API_HOST };
