/**
 * Zoho CRM REST client (native `fetch`), API v8.
 *
 * Env (injected by the plugin worker, read at call time so tests can require the
 * module without credentials):
 *   ZOHO_CRM_API_DOMAIN    the account's API domain from the OAuth token response
 *                          (`api_domain`), e.g. https://www.zohoapis.eu
 *   ZOHO_CRM_ACCESS_TOKEN  OAuth access token, sent as `Authorization: Zoho-oauthtoken`
 *
 * Paths are relative to `/crm/v8`: "/Contacts/search", "/Deals/123".
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; ZohoApiError
 * also keeps the HTTP `status` and Zoho's error `code` (INVALID_DATA,
 * DUPLICATE_DATA, MANDATORY_NOT_FOUND …).
 *
 * Rate limits: Zoho counts API credits per 24 hours and concurrent calls per
 * user; over the limit it answers 429. 429 means the request was not processed,
 * so it is retried for any method; 5xx and network errors are retried for GETs
 * only (a write that timed out may have gone through).
 *
 * @see https://www.zoho.com/crm/developer/docs/api/v8/
 * @see https://www.zoho.com/crm/developer/docs/api/v8/api-limits.html
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_PATH = "/crm/v8";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connection() {
  const base = (process.env.ZOHO_CRM_API_DOMAIN || "").trim().replace(/\/+$/, "");
  const token = (process.env.ZOHO_CRM_ACCESS_TOKEN || "").trim();
  if (!base || !token) {
    throw toolError(
      "INTERNAL",
      "The Zoho CRM connection is not configured (missing API domain or access token).",
    );
  }
  return { base, headers: { Authorization: `Zoho-oauthtoken ${token}` } };
}

/** `{ code, message, details }` from a Zoho error body (top level or first `data` entry). */
function providerError(rawBody) {
  if (!rawBody || /^\s*</.test(rawBody)) return {};
  try {
    const parsed = JSON.parse(rawBody);
    const entry = Array.isArray(parsed?.data) ? parsed.data[0] : parsed;
    return {
      code: typeof entry?.code === "string" ? entry.code : undefined,
      message: typeof entry?.message === "string" ? entry.message : undefined,
      details: entry?.details && typeof entry.details === "object" ? entry.details : undefined,
    };
  } catch {
    return {};
  }
}

function providerMessage(status, zoho, idempotent) {
  if (status === 401 && zoho.code === "OAUTH_SCOPE_MISMATCH") {
    return (
      "The Zoho CRM connection is missing a permission this needs. The merchant needs to " +
      "reconnect Zoho CRM in the plugin settings and approve all requested permissions."
    );
  }
  if (status === 401) {
    return (
      "Zoho CRM rejected the access token (it may have expired or been revoked). Try once more " +
      "in a moment; if it keeps failing, the merchant needs to reconnect Zoho CRM in the " +
      "plugin settings."
    );
  }
  if (status === 403 || zoho.code === "NO_PERMISSION" || zoho.code === "AUTHORIZATION_FAILED") {
    return (
      "Zoho CRM does not allow this for the connected user" +
      (zoho.message ? ` (${zoho.message})` : "") +
      ". The user who connected Zoho may lack permission for this module or record: hand off " +
      "to the team."
    );
  }
  if (status === 429) {
    return (
      "Zoho CRM is limiting requests (too many at once, or the account's daily API credits are " +
      "used up). Try again in a moment; if it persists, hand off to the team."
    );
  }
  if (status >= 500 && !idempotent) {
    return (
      `Zoho CRM failed (HTTP ${status}) while saving; the change may or may not have been ` +
      "made. Check the record before trying again."
    );
  }
  const parts = [zoho.message, zoho.details?.api_name && `field ${zoho.details.api_name}`]
    .filter(Boolean)
    .join(", ");
  if (parts) return `Zoho CRM refused: ${parts}${zoho.code ? ` (${zoho.code})` : ""}.`;
  return `Zoho CRM answered HTTP ${status}.`;
}

class ZohoApiError extends ToolError {
  constructor({ method, path, status, rawBody }) {
    const idempotent = method === "GET";
    const zoho = providerError(rawBody);
    let code = codeForHttpStatus(status, { idempotent });
    if (zoho.code === "OAUTH_SCOPE_MISMATCH") code = "SCOPE_MISSING";
    else if (zoho.code === "DUPLICATE_DATA") code = "PROVIDER_REFUSED";
    super(code, providerMessage(status, zoho, idempotent), {
      details: {
        path,
        status,
        ...(zoho.code ? { zohoCode: zoho.code } : {}),
        ...(zoho.details?.api_name ? { field: zoho.details.api_name } : {}),
      },
    });
    this.name = "ZohoApiError";
    this.status = status;
    this.zohoCode = zoho.code;
    this.zohoDetails = zoho.details;
    this.notFound =
      status === 404 || (zoho.code === "INVALID_DATA" && zoho.details?.api_name === "id");
  }
}

function retryWait(response, attempt) {
  const retryAfter = Number(response.headers.get("retry-after"));
  if (response.status === 429 && retryAfter > 0) return Math.min(retryAfter * 1000, 5000);
  return Math.pow(2, attempt) * 400;
}

/**
 * Call the Zoho CRM API and return the parsed body. A 204 (Zoho's answer to a
 * search or related list with nothing in it) returns null.
 *
 * @param {"GET"|"POST"|"PUT"} method
 * @param {string} path - relative to /crm/v8, e.g. "/Leads/search".
 * @param {{ query?: Record<string, unknown>, body?: object }} [options]
 */
async function zohoRequest(method, path, { query, body } = {}) {
  const { base, headers } = connection();
  const url = new URL(base + API_PATH + path);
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
          ? "Zoho CRM did not respond. Try again in a moment."
          : "Zoho CRM did not respond while saving; the change may or may not have been made. " +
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

    if (response.status === 204) return null;
    const text = await response.text();
    if (!response.ok) {
      throw new ZohoApiError({ method, path, status: response.status, rawBody: text });
    }
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      throw toolError(
        idempotent ? "PROVIDER_DOWN" : "OUTCOME_UNKNOWN",
        "Zoho CRM returned a response that is not JSON.",
        { details: { path, status: response.status } },
      );
    }
    return parsed;
  }
}

/**
 * A single-record write (`{ data: [record] }`) and its one result. Zoho answers
 * a failed record inside `data` (HTTP 400/202/207), so the entry is checked too.
 * Returns the entry's `details` (holds the record `id`).
 */
async function zohoWrite(method, path, record) {
  const res = await zohoRequest(method, path, { body: { data: [record] } });
  const entry = Array.isArray(res?.data) ? res.data[0] : null;
  if (!entry || entry.status !== "success") {
    throw new ZohoApiError({
      method,
      path,
      status: 400,
      rawBody: JSON.stringify(entry || res || {}),
    });
  }
  return entry.details || {};
}

const zohoGet = (path, query) => zohoRequest("GET", path, { query });
const zohoPost = (path, record) => zohoWrite("POST", path, record);
const zohoPut = (path, record) => zohoWrite("PUT", path, record);

module.exports = { zohoRequest, zohoGet, zohoPost, zohoPut, ZohoApiError };
