/**
 * Kommo REST API v4 client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require the
 * module without credentials):
 *   KOMMO_API_BASE      https://<subdomain>.kommo.com
 *   KOMMO_ACCESS_TOKEN  long-lived token, sent as `Authorization: Bearer`
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; KommoApiError
 * also keeps the HTTP `status` and a `notFound` flag.
 *
 * Kommo answers lists that match nothing with `204 No Content`, read here as
 * `null`. Errors are `application/problem+json` (`title`, `detail`, and on 400
 * `validation-errors[].errors[].{path, detail}`).
 *
 * Rate limits (https://developers.kommo.com/docs/limitations): 7 requests per
 * second, answered with 429; an IP that keeps exceeding it is blocked with 403.
 * 429 means the request was not processed, so it is retried for any method; 5xx
 * and network errors are retried for GETs only.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connection() {
  const base = (process.env.KOMMO_API_BASE || "").trim().replace(/\/+$/, "");
  const token = (process.env.KOMMO_ACCESS_TOKEN || "").trim();
  if (!base || !token) {
    throw toolError(
      "INTERNAL",
      "The Kommo connection is not configured (missing subdomain or token).",
    );
  }
  return { base, headers: { Authorization: `Bearer ${token}` } };
}

class KommoApiError extends ToolError {
  constructor({ method, path, status, rawBody }) {
    const idempotent = method === "GET";
    super(codeForHttpStatus(status, { idempotent }), providerMessage(status, rawBody, idempotent), {
      details: { path, status },
    });
    this.name = "KommoApiError";
    this.status = status;
    this.notFound = status === 404;
  }
}

/** The human part of a Kommo problem+json body, with validation errors. */
function providerError(rawBody) {
  if (!rawBody || /^\s*</.test(rawBody)) return "";
  try {
    const parsed = JSON.parse(rawBody);
    const validation = (parsed?.["validation-errors"] || [])
      .flatMap((entry) => entry?.errors || [])
      .map((e) => [e?.path, e?.detail].filter(Boolean).join(": "))
      .filter(Boolean);
    if (validation.length) return validation.join("; ");
    return typeof parsed?.detail === "string" ? parsed.detail : "";
  } catch {
    return "";
  }
}

function providerMessage(status, rawBody, idempotent) {
  const detail = providerError(rawBody);
  if (status === 401) {
    return (
      "Kommo rejected the token (it may have expired or been revoked). The merchant needs to " +
      "generate a new long-lived token and save it in the plugin settings. Hand off to the team."
    );
  }
  if (status === 402) {
    return "Kommo refused: the account's subscription is not paid. Hand off to the team.";
  }
  if (status === 403) {
    return (
      "Kommo does not allow this for the connected user" +
      (detail ? ` (${detail})` : "") +
      ". The user may lack rights on this record, or Kommo is blocking requests after too " +
      "many calls: hand off to the team."
    );
  }
  if (status === 429) {
    return "Kommo is limiting requests (7 per second). Try again in a moment.";
  }
  if (status >= 500 && !idempotent) {
    return (
      `Kommo failed (HTTP ${status}) while saving; the change may or may not have been made. ` +
      "Check the record before trying again."
    );
  }
  if (detail) return `Kommo refused: ${detail}`;
  return `Kommo answered HTTP ${status}.`;
}

/** `filter[id][]` style keys take arrays as repeated parameters. */
function appendQuery(url, query) {
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
}

/**
 * Call the Kommo API and return the parsed body, or null for 204 No Content.
 *
 * @param {"GET"|"POST"|"PATCH"} method
 * @param {string} path - e.g. "/api/v4/contacts".
 * @param {{ query?: Record<string, unknown>, body?: unknown }} [options]
 */
async function kommoRequest(method, path, { query, body } = {}) {
  const { base, headers } = connection();
  const url = new URL(base + path);
  appendQuery(url, query);
  const idempotent = method === "GET";
  const init = {
    method,
    headers: {
      ...headers,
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
          ? "Kommo did not respond. Try again in a moment."
          : "Kommo did not respond while saving; the change may or may not have been made. " +
              "Check the record before trying again.",
        { details: { path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      // Kommo sends no Retry-After; the limit is per second.
      await sleep(Math.pow(2, attempt) * 300);
      continue;
    }

    if (response.status === 204) return null;
    const text = await response.text();
    if (!response.ok)
      throw new KommoApiError({ method, path, status: response.status, rawBody: text });
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw toolError(
        idempotent ? "PROVIDER_DOWN" : "OUTCOME_UNKNOWN",
        "Kommo returned a response that is not JSON.",
        { details: { path, status: response.status } },
      );
    }
  }
}

const kommoGet = (path, query) => kommoRequest("GET", path, { query });
const kommoPost = (path, body) => kommoRequest("POST", path, { body });
const kommoPatch = (path, body) => kommoRequest("PATCH", path, { body });

module.exports = { kommoRequest, kommoGet, kommoPost, kommoPatch, KommoApiError };
