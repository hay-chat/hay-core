/**
 * Attio REST client (native `fetch`), https://api.attio.com/v2.
 *
 * Env (injected by the plugin worker, read at call time so tests can require the
 * module without credentials):
 *   ATTIO_ACCESS_TOKEN  OAuth access token or workspace access token (Bearer)
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; AttioApiError
 * also keeps the HTTP `status`, Attio's error `code` and a `notFound` flag.
 * Attio error bodies are `{ status_code, type, code, message }`.
 *
 * Rate limits (https://docs.attio.com/rest-api/guides/rate-limiting): 100 reads
 * and 25 writes per second, plus score-based limits on the query endpoints. A
 * 429 carries `Retry-After` (an HTTP date, usually the next second) and was not
 * processed, so it is retried for any method. 5xx and network errors are
 * retried only for reads: GET and the `/query` endpoints (POST, but read-only).
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_BASE = "https://api.attio.com";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function token() {
  const value = (process.env.ATTIO_ACCESS_TOKEN || "").trim();
  if (!value) {
    throw toolError("INTERNAL", "The Attio connection is not configured (missing access token).");
  }
  return value;
}

class AttioApiError extends ToolError {
  constructor({ path, status, rawBody, idempotent }) {
    const body = parse(rawBody);
    super(codeForHttpStatus(status, { idempotent }), providerMessage(status, body, idempotent), {
      details: { path, status, ...(body?.code ? { attioCode: body.code } : {}) },
    });
    this.name = "AttioApiError";
    this.status = status;
    this.attioCode = body?.code;
    this.notFound = status === 404;
  }
}

function parse(rawBody) {
  if (!rawBody) return null;
  try {
    return JSON.parse(rawBody);
  } catch {
    return null;
  }
}

function providerMessage(status, body, idempotent) {
  const detail = typeof body?.message === "string" ? body.message.trim() : "";
  if (status === 401) {
    return (
      "Attio rejected the access token (it may have been revoked or the app uninstalled). " +
      "The merchant needs to reconnect Attio in the plugin settings."
    );
  }
  if (status === 403) {
    return (
      "Attio does not allow this for the connection" +
      (detail ? ` (${detail})` : "") +
      ". The token may lack a scope or access to this object or list: hand off to the team."
    );
  }
  if (status === 429) {
    return "Attio is limiting requests. Try again in a moment; if it persists, hand off to the team.";
  }
  if (status >= 500 && !idempotent) {
    return (
      `Attio failed (HTTP ${status}) while saving; the change may or may not have been made. ` +
      "Check the record before trying again."
    );
  }
  if (detail) return `Attio refused: ${detail}`;
  return `Attio answered HTTP ${status}.`;
}

/** Milliseconds until the `Retry-After` date (or seconds), capped; backoff otherwise. */
function retryWait(response, attempt) {
  const header = response.headers.get("retry-after");
  if (response.status === 429 && header) {
    const seconds = Number(header);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(ms)) return Math.min(Math.max(ms, 50), 2500);
  }
  return Math.pow(2, attempt) * 250;
}

/**
 * Call the Attio API and return the parsed body (`{ data }`).
 *
 * @param {"GET"|"POST"|"PUT"|"PATCH"} method
 * @param {string} path - e.g. "/v2/objects/people/records/query".
 * @param {{ query?: Record<string, unknown>, body?: object }} [options]
 */
async function attioRequest(method, path, { query, body } = {}) {
  const url = new URL(API_BASE + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  const idempotent = method === "GET" || (method === "POST" && path.endsWith("/query"));
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
    } catch (err) {
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Attio did not respond. Try again in a moment."
          : "Attio did not respond while saving; the change may or may not have been made. " +
              "Check the record before trying again.",
        { details: { path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(retryWait(response, attempt));
      continue;
    }

    const text = await response.text();
    if (!response.ok) {
      throw new AttioApiError({ path, status: response.status, rawBody: text, idempotent });
    }
    if (!text) return null;
    const parsed = parse(text);
    if (parsed === null) {
      throw toolError(
        idempotent ? "PROVIDER_DOWN" : "OUTCOME_UNKNOWN",
        "Attio returned a response that is not JSON.",
        { details: { path, status: response.status } },
      );
    }
    return parsed;
  }
}

const attioGet = (path, query) => attioRequest("GET", path, { query });
const attioPost = (path, body) => attioRequest("POST", path, { body });
const attioPut = (path, body, query) => attioRequest("PUT", path, { body, query });
const attioPatch = (path, body) => attioRequest("PATCH", path, { body });

module.exports = { attioRequest, attioGet, attioPost, attioPut, attioPatch, AttioApiError };
