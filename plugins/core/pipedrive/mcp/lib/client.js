/**
 * Pipedrive REST client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require the
 * module without credentials):
 *   PIPEDRIVE_API_BASE      https://<company>.pipedrive.com
 *   PIPEDRIVE_ACCESS_TOKEN  OAuth access token, sent as `Authorization: Bearer`, or
 *   PIPEDRIVE_API_TOKEN     personal API token, sent as `x-api-token`
 *
 * Paths name their API version: "/api/v2/persons/search", "/api/v1/notes" (notes
 * and leads have no v2 endpoints yet).
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; PipedriveApiError
 * also keeps the HTTP `status` and a `notFound` flag.
 *
 * Rate limits (https://pipedrive.readme.io/docs/core-api-concepts-rate-limiting):
 * a daily token budget per company plus a burst limit per 2-second window (search:
 * 10 requests per 2 s). Both answer 429; Cloudflare may answer 403 with an HTML
 * page to clients that keep going. 429 means the request was not processed, so it
 * is retried for any method; 5xx and network errors are retried for GETs only.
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
  const base = (process.env.PIPEDRIVE_API_BASE || "").trim().replace(/\/+$/, "");
  const accessToken = (process.env.PIPEDRIVE_ACCESS_TOKEN || "").trim();
  const apiToken = (process.env.PIPEDRIVE_API_TOKEN || "").trim();
  if (!base || (!accessToken && !apiToken)) {
    throw toolError(
      "INTERNAL",
      "The Pipedrive connection is not configured (missing company domain or credentials).",
    );
  }
  const headers = accessToken
    ? { Authorization: `Bearer ${accessToken}` }
    : { "x-api-token": apiToken };
  return { base, oauth: Boolean(accessToken), headers };
}

class PipedriveApiError extends ToolError {
  constructor({ method, path, status, rawBody, oauth }) {
    const idempotent = method === "GET";
    const cloudflareBlock = status === 403 && isHtml(rawBody);
    super(
      cloudflareBlock ? "RATE_LIMITED" : codeForHttpStatus(status, { idempotent }),
      providerMessage(status, rawBody, { oauth, cloudflareBlock, idempotent }),
      { details: { path, status }, ...(cloudflareBlock ? { retryable: true } : {}) },
    );
    this.name = "PipedriveApiError";
    this.status = status;
    this.notFound = status === 404 || status === 410;
  }
}

const isHtml = (text) => /^\s*</.test(text || "");

/** The human part of a Pipedrive error body (`{ success: false, error, error_info }`). */
function providerError(rawBody) {
  if (!rawBody || isHtml(rawBody)) return "";
  try {
    const parsed = JSON.parse(rawBody);
    return [parsed?.error, parsed?.error_info]
      .filter((part) => typeof part === "string" && part.trim())
      .filter((part, i, all) => all.indexOf(part) === i)
      .join(" — ");
  } catch {
    return "";
  }
}

function providerMessage(status, rawBody, { oauth, cloudflareBlock, idempotent }) {
  const detail = providerError(rawBody);
  if (status === 401) {
    return oauth
      ? "Pipedrive rejected the access token (it may have expired or been revoked). Try once " +
          "more in a moment; if it keeps failing, the merchant needs to reconnect Pipedrive in " +
          "the plugin settings."
      : "Pipedrive rejected the API token. The merchant needs to copy it again from Company " +
          "settings → Personal preferences → API and save it in the plugin settings.";
  }
  if (cloudflareBlock) {
    return "Pipedrive is temporarily blocking requests from this connection. Wait a few minutes before trying again.";
  }
  if (status === 403) {
    return (
      "Pipedrive does not allow this for the connected user" +
      (detail ? ` (${detail})` : "") +
      ". The connected user may lack permission for this record, or the app lacks the scope: " +
      "hand off to the team."
    );
  }
  if (status === 402) {
    return `Pipedrive refused: this feature is not included in the account's plan${detail ? ` (${detail})` : ""}.`;
  }
  if (status === 429) {
    return (
      "Pipedrive is limiting requests (burst limit, or the company's daily API budget is used " +
      "up). Try again in a moment; if it persists, hand off to the team."
    );
  }
  if (status >= 500 && !idempotent) {
    return (
      `Pipedrive failed (HTTP ${status}) while saving; the change may or may not have been ` +
      "made. Check the record before trying again."
    );
  }
  if (detail) return `Pipedrive refused: ${detail}`;
  return `Pipedrive answered HTTP ${status}.`;
}

function retryWait(response, attempt) {
  // Pipedrive sends no Retry-After; x-ratelimit-reset is the time until the
  // 2-second burst window resets.
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (response.status === 429 && reset > 0) return Math.min(reset * 1000, 2500);
  return Math.pow(2, attempt) * 400;
}

/**
 * Call the Pipedrive API and return the parsed body (`{ success, data, additional_data }`).
 *
 * @param {"GET"|"POST"|"PATCH"} method
 * @param {string} path - e.g. "/api/v2/persons/search" or "/api/v1/leads".
 * @param {{ query?: Record<string, unknown>, body?: object }} [options]
 */
async function pdRequest(method, path, { query, body } = {}) {
  const { base, oauth, headers } = connection();
  const url = new URL(base + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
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
          ? "Pipedrive did not respond. Try again in a moment."
          : "Pipedrive did not respond while saving; the change may or may not have been made. " +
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
      throw new PipedriveApiError({ method, path, status: response.status, rawBody: text, oauth });
    }
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw toolError(
        idempotent ? "PROVIDER_DOWN" : "OUTCOME_UNKNOWN",
        "Pipedrive returned a response that is not JSON.",
        { details: { path, status: response.status } },
      );
    }
  }
}

const pdGet = (path, query) => pdRequest("GET", path, { query });
const pdPost = (path, body) => pdRequest("POST", path, { body });
const pdPatch = (path, body) => pdRequest("PATCH", path, { body });

module.exports = { pdRequest, pdGet, pdPost, pdPatch, PipedriveApiError };
