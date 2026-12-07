/**
 * Calendly API v2 client (native `fetch`, no axios).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   CALENDLY_ACCESS_TOKEN  OAuth access token or personal access token (Bearer)
 *
 * Calendly addresses resources by full URI (`https://api.calendly.com/event_types/<uuid>`),
 * so `calApi` takes either a path or such a URI. Any other host is refused: the
 * token is only ever sent to api.calendly.com.
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; CalendlyApiError
 * also keeps the HTTP `status`. Error bodies look like
 * `{ title, message, details?: [{ parameter, message }] }`.
 *
 * Replay policy: 429 was never processed, so any method may retry (honouring
 * Retry-After). A transport error, timeout or 5xx may have been applied (a
 * re-POSTed invitee books twice), so only idempotent GETs are replayed.
 *
 * @see https://developer.calendly.com/api-docs
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://api.calendly.com";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
const PAGE_SIZE = 100;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function authHeader() {
  const token = (process.env.CALENDLY_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError("INTERNAL", "The Calendly connection is not configured (missing token).");
  }
  return `Bearer ${token}`;
}

class CalendlyApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      providerMessage(method, status, rawBody),
      {
        details: { method, path, status },
      },
    );
    this.name = "CalendlyApiError";
    this.status = status;
    this.providerText = rawBody || "";
  }
}

/** The human part of a Calendly error body, so the agent can relay the actual reason. */
function providerMessage(method, status, rawBody) {
  if (status === 401) {
    return "Calendly rejected the connection. The plugin needs to be reconnected in Hay.";
  }
  if (status >= 500 && method !== "GET") {
    return (
      `Calendly failed (HTTP ${status}) and did not confirm whether this change went through. ` +
      "Check the customer's meetings with list_bookings before trying again."
    );
  }
  let parsed = null;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    parsed = null;
  }
  const parts = [];
  if (parsed && typeof parsed === "object") {
    if (typeof parsed.message === "string" && parsed.message) parts.push(parsed.message);
    if (Array.isArray(parsed.details)) {
      for (const d of parsed.details) {
        if (d && typeof d.message === "string") {
          parts.push(d.parameter ? `${d.parameter}: ${d.message}` : d.message);
        }
      }
    }
  }
  if (status === 403) {
    return (
      "Calendly did not allow this" +
      (parts.length ? ` (${parts.join(" — ")})` : "") +
      ". The connected account may lack a permission or a paid plan."
    );
  }
  if (status === 429) return "Calendly is rate limiting requests. Wait a minute and try again.";
  if (parts.length) return `Calendly refused: ${parts.join(" — ")}`;
  if (!rawBody) return `Calendly answered HTTP ${status} with no details.`;
  return `Calendly answered HTTP ${status}: ${String(rawBody).slice(0, 300)}`;
}

/** Resolve a path ("/users/me") or a Calendly resource URI to a URL on api.calendly.com. */
function toUrl(pathOrUri) {
  const url = new URL(String(pathOrUri), BASE_URL);
  if (url.origin !== BASE_URL) {
    throw toolError("BAD_INPUT", `Not a Calendly API address: ${pathOrUri}`);
  }
  return url;
}

/**
 * Call the Calendly API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} pathOrUri - "/scheduled_events" or "https://api.calendly.com/…"
 * @param {{ query?: object, body?: object }} [options]
 */
async function calApi(method, pathOrUri, { query, body } = {}) {
  const url = toUrl(pathOrUri);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  const path = url.pathname;
  const headers = { Authorization: authHeader(), Accept: "application/json" };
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
      if (method === "GET" && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      const idempotent = method === "GET";
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Calendly did not respond. Try again in a moment."
          : "Calendly did not confirm whether this change went through. Check the customer's " +
              "meetings with list_bookings before trying again.",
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
          : Math.pow(2, attempt) * 400;
      await sleep(wait);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new CalendlyApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

/**
 * Read every page of a list endpoint (up to `maxPages`), following
 * `pagination.next_page_token`. Returns `{ items, truncated }`.
 */
async function calListAll(path, query = {}, { maxPages = 5, pageSize = PAGE_SIZE } = {}) {
  const items = [];
  let pageToken;
  for (let page = 0; page < maxPages; page += 1) {
    const res = await calApi("GET", path, {
      query: { ...query, count: pageSize, page_token: pageToken },
    });
    if (Array.isArray(res?.collection)) items.push(...res.collection);
    pageToken = res?.pagination?.next_page_token;
    if (!pageToken) return { items, truncated: false };
  }
  return { items, truncated: true };
}

module.exports = { calApi, calListAll, CalendlyApiError, BASE_URL };
