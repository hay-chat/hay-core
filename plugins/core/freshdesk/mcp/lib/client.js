/**
 * Freshdesk REST API v2 client (native `fetch`, no axios).
 *
 * Docs: https://developers.freshdesk.com/api/
 *   - Auth: HTTP Basic with the agent's API key as the username and any
 *     password ("X"), against https://<subdomain>.freshdesk.com/api/v2.
 *   - Errors: `{ description, errors: [{ field, message, code }] }`.
 *   - 429 carries `Retry-After` (seconds).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   FRESHDESK_SUBDOMAIN  e.g. "acme" for acme.freshdesk.com
 *   FRESHDESK_API_KEY    the agent API key (Profile settings → API key)
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors. Replay
 * policy: 429 was never processed, so any method may retry. A transport
 * error, timeout or 5xx may have been applied (a re-POSTed reply would email
 * the customer twice), so only idempotent GETs are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
/** Backoff base between retries; tests set it to 0. */
const timing = { backoffMs: 400 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connection() {
  const subdomain = (process.env.FRESHDESK_SUBDOMAIN || "").trim().toLowerCase();
  const apiKey = (process.env.FRESHDESK_API_KEY || "").trim();
  if (!subdomain || !apiKey) {
    throw toolError(
      "INTERNAL",
      "The Freshdesk connection is not configured (missing subdomain or API key).",
    );
  }
  return { subdomain, apiKey };
}

/** The helpdesk's base URL, e.g. https://acme.freshdesk.com. */
function baseUrl() {
  return `https://${connection().subdomain}.freshdesk.com`;
}

class FreshdeskApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      providerMessage(method, status, rawBody),
      { details: { method, path, status } },
    );
    this.name = "FreshdeskApiError";
    this.status = status;
  }
}

/** The human part of a Freshdesk error body, so the agent can relay the actual reason. */
function providerMessage(method, status, rawBody) {
  if (status === 401) {
    return "Freshdesk rejected the API key. The plugin needs to be reconnected in Hay.chat.";
  }
  if (status === 403) {
    return (
      "The Freshdesk agent whose API key is connected is not allowed to do this (missing " +
      "permission or a feature not on this plan). Hand off to the team."
    );
  }
  if (status === 429) {
    return "Freshdesk is rate limiting this account. Wait a minute and try again.";
  }
  if (status >= 500 && method !== "GET") {
    return (
      `Freshdesk answered HTTP ${status}, so this change may or may not have been saved. ` +
      "Check the ticket with freshdesk_get_ticket before trying again."
    );
  }
  if (!rawBody) return `Freshdesk answered HTTP ${status} with no details.`;
  try {
    const parsed = JSON.parse(rawBody);
    const errors = Array.isArray(parsed?.errors)
      ? parsed.errors.map((e) => [e?.field, e?.message].filter(Boolean).join(": ")).filter(Boolean)
      : [];
    const parts = [parsed?.description, parsed?.message, ...errors].filter(
      (p, i, all) => typeof p === "string" && p && all.indexOf(p) === i,
    );
    if (parts.length) return `Freshdesk refused: ${parts.join(" — ")}`;
    return `Freshdesk answered HTTP ${status}.`;
  } catch {
    return `Freshdesk answered HTTP ${status}: ${rawBody.slice(0, 300)}`;
  }
}

/**
 * Call the Freshdesk API and return the parsed JSON body (null for 204).
 *
 * @param {string} method
 * @param {string} path - Path below /api/v2, beginning with "/", e.g. "/tickets/12".
 * @param {{ query?: object, body?: object }} [options]
 */
async function fdApi(method, path, { query, body } = {}) {
  const { apiKey } = connection();
  const url = new URL(`${baseUrl()}/api/v2${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }

  const headers = {
    Authorization: "Basic " + Buffer.from(`${apiKey}:X`).toString("base64"),
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      const idempotent = method === "GET";
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * timing.backoffMs);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Freshdesk did not respond. Try again in a moment."
          : "Freshdesk did not confirm whether this change went through. Check the ticket with " +
              "freshdesk_get_ticket before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (response.status >= 500 && method === "GET");
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait =
        response.status === 429 && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : Math.pow(2, attempt) * timing.backoffMs;
      await sleep(wait);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new FreshdeskApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

module.exports = { fdApi, baseUrl, FreshdeskApiError, timing };
