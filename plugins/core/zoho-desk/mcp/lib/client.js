/**
 * Zoho Desk REST API v1 client (native `fetch`).
 *
 * Env (injected by the plugin worker, see src/mcp-process.ts; read at call
 * time so tests can require the module without credentials, and so a server
 * restarted with a new token uses it):
 *   ZOHO_DESK_URL           the account's Zoho Desk host, e.g. https://desk.zoho.eu
 *   ZOHO_DESK_ACCESS_TOKEN  OAuth access token, sent as `Authorization: Zoho-oauthtoken`
 *   ZOHO_DESK_ORG_ID        optional `orgId` header (the token is already bound to one portal)
 *
 * Paths are relative to /api/v1: "/tickets/123", "/contacts/search".
 *
 * Errors: `{ errorCode, message, errors: [{ fieldName, errorType }] }`. Every
 * failure is a ToolError from @hay/plugin-sdk/tool-errors; ZohoDeskApiError
 * also keeps the HTTP `status` and Zoho's `errorCode`.
 *
 * Rate limits: API credits per day and concurrent calls per portal; over
 * either Zoho answers 429 (THRESHOLD_EXCEEDED / TOO_MANY_REQUESTS), with
 * `Retry-After` once the daily credits are used up. 429 means the request was
 * not processed, so it is retried for any method; 5xx and network errors are
 * retried for GETs only (a reply that timed out may have been emailed).
 *
 * @see https://desk.zoho.com/DeskAPIDocument (Getting Started, Errors, API Credits)
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_PATH = "/api/v1";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
/** Backoff base between retries; tests set it to 0. */
const timing = { backoffMs: 400 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connection() {
  const base = (process.env.ZOHO_DESK_URL || "").trim().replace(/\/+$/, "");
  const token = (process.env.ZOHO_DESK_ACCESS_TOKEN || "").trim();
  const orgId = (process.env.ZOHO_DESK_ORG_ID || "").trim();
  if (!base || !token) {
    throw toolError(
      "INTERNAL",
      "The Zoho Desk connection is not configured (missing Zoho Desk address or access token).",
    );
  }
  return {
    base,
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      ...(orgId ? { orgId } : {}),
    },
  };
}

/** `{ code, message, fields }` from a Zoho Desk error body. */
function providerError(rawBody) {
  if (!rawBody || /^\s*</.test(rawBody)) return { fields: [] };
  try {
    const parsed = JSON.parse(rawBody);
    const fields = Array.isArray(parsed?.errors)
      ? parsed.errors
          .map((e) => [e?.fieldName, e?.errorType].filter((p) => typeof p === "string").join(" "))
          .filter(Boolean)
      : [];
    return {
      code: typeof parsed?.errorCode === "string" ? parsed.errorCode : undefined,
      message: typeof parsed?.message === "string" ? parsed.message : undefined,
      fields,
    };
  } catch {
    return { fields: [] };
  }
}

function providerMessage(status, zoho, idempotent) {
  if (zoho.code === "SCOPE_MISMATCH") {
    return (
      "The Zoho Desk connection is missing a permission this needs. The merchant needs to " +
      "reconnect Zoho Desk in the plugin settings and approve all requested permissions."
    );
  }
  if (zoho.code === "OAUTH_ORG_MISMATCH") {
    return (
      "The Zoho Desk organization ID in the plugin settings does not match the connected " +
      "portal. The merchant needs to clear it or reconnect: hand off to the team."
    );
  }
  if (status === 401) {
    return (
      "Zoho Desk rejected the access token (it may have expired or been revoked). Try once " +
      "more in a moment; if it keeps failing, the merchant needs to reconnect Zoho Desk in the " +
      "plugin settings."
    );
  }
  if (status === 403) {
    return (
      "Zoho Desk does not allow this for the connected agent" +
      (zoho.message ? ` (${zoho.message})` : "") +
      ". The agent who connected Zoho Desk may lack permission for this department or ticket, " +
      "or the plan may not include it: hand off to the team."
    );
  }
  if (status === 429) {
    return (
      "Zoho Desk is limiting requests (too many at once, or the portal's daily API credits " +
      "are used up). Try again in a moment; if it persists, hand off to the team."
    );
  }
  if (status >= 500 && !idempotent) {
    return (
      `Zoho Desk failed (HTTP ${status}) while saving; the change may or may not have been ` +
      "made. Check the ticket with zoho_desk_get_ticket before trying again."
    );
  }
  const parts = [zoho.message, zoho.fields.length ? `fields: ${zoho.fields.join(", ")}` : null]
    .filter(Boolean)
    .join("; ");
  if (parts) return `Zoho Desk refused: ${parts}${zoho.code ? ` (${zoho.code})` : ""}.`;
  return `Zoho Desk answered HTTP ${status}.`;
}

class ZohoDeskApiError extends ToolError {
  constructor({ method, path, status, rawBody }) {
    const idempotent = method === "GET";
    const zoho = providerError(rawBody);
    let code = codeForHttpStatus(status, { idempotent });
    if (zoho.code === "SCOPE_MISMATCH") code = "SCOPE_MISSING";
    else if (status === 403) code = "PROVIDER_REFUSED";
    else if (zoho.code === "URL_NOT_FOUND") code = "NOT_FOUND";
    super(code, providerMessage(status, zoho, idempotent), {
      details: {
        path,
        status,
        ...(zoho.code ? { zohoCode: zoho.code } : {}),
        ...(zoho.fields.length ? { fields: zoho.fields } : {}),
      },
    });
    this.name = "ZohoDeskApiError";
    this.status = status;
    this.zohoCode = zoho.code;
  }
}

function retryWait(response, attempt) {
  const retryAfter = Number(response.headers.get("retry-after"));
  if (response.status === 429 && retryAfter > 0) return Math.min(retryAfter * 1000, 5000);
  return Math.pow(2, attempt) * timing.backoffMs;
}

/**
 * Call the Zoho Desk API and return the parsed body (null for 204, which Zoho
 * Desk answers for a search or list with nothing in it).
 *
 * @param {"GET"|"POST"|"PATCH"} method
 * @param {string} path - relative to /api/v1, e.g. "/tickets/search".
 * @param {{ query?: Record<string, unknown>, body?: object }} [options]
 */
async function zdApi(method, path, { query, body } = {}) {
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
        await sleep(Math.pow(2, attempt) * timing.backoffMs);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Zoho Desk did not respond. Try again in a moment."
          : "Zoho Desk did not respond while saving; the change may or may not have been made. " +
              "Check the ticket with zoho_desk_get_ticket before trying again.",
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
      throw new ZohoDeskApiError({ method, path, status: response.status, rawBody: text });
    }
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw toolError(
        idempotent ? "PROVIDER_DOWN" : "OUTCOME_UNKNOWN",
        "Zoho Desk returned a response that is not JSON.",
        { details: { path, status: response.status } },
      );
    }
  }
}

/** The `data` array of a list or search answer (empty for 204). */
function dataOf(res) {
  return Array.isArray(res?.data) ? res.data : [];
}

/** The account's Zoho Desk host, e.g. https://desk.zoho.eu. */
function deskUrl() {
  return connection().base;
}

module.exports = { zdApi, dataOf, deskUrl, ZohoDeskApiError, timing };
