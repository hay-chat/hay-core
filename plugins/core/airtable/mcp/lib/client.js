/**
 * Airtable Web API client (native `fetch`).
 *
 * Docs: https://airtable.com/developers/web/api/introduction
 *   Auth: `Authorization: Bearer <personal access token>`.
 *   Errors: https://airtable.com/developers/web/api/errors
 *     body `{ "error": { "type", "message" } }` or `{ "error": "NOT_FOUND" }`.
 *   Rate limits: https://airtable.com/developers/web/api/rate-limits
 *     5 requests/second per base; after a 429 the client must wait 30 seconds.
 *
 * Env (read at call time so tests can require the module without it):
 *   AIRTABLE_API_TOKEN  personal access token
 *
 * Replay policy: a 429 is never retried here (Airtable blocks for 30 s, too long
 * for a chat turn); the agent gets RATE_LIMITED and a "try again shortly". A
 * transport error or 5xx is replayed for reads only: a re-sent create could add
 * the row twice. Requests to one base are spaced so we stay under 5/s.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://api.airtable.com";
const MAX_READ_RETRIES = 2;
const TIMEOUT_MS = 30000;

const timing = { minIntervalMs: 220, backoffMs: 400 };
const nextSlot = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Space requests to one base (or to the meta API) at most 5 per second. */
async function throttle(key) {
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(key) || 0);
  nextSlot.set(key, at + timing.minIntervalMs);
  if (at > now) await sleep(at - now);
}

/** Tests: no spacing, short backoff. */
function setTiming(overrides) {
  Object.assign(timing, overrides);
  nextSlot.clear();
}

function token() {
  const value = (process.env.AIRTABLE_API_TOKEN || "").trim();
  if (!value) {
    throw toolError("INTERNAL", "The Airtable connection is not configured (missing access token).");
  }
  return value;
}

/** The human part of an Airtable error body. */
function providerMessage(status, rawBody) {
  let type = "";
  let message = "";
  try {
    const parsed = JSON.parse(rawBody);
    const err = parsed && parsed.error;
    if (typeof err === "string") type = err;
    else if (err && typeof err === "object") {
      type = typeof err.type === "string" ? err.type : "";
      message = typeof err.message === "string" ? err.message : "";
    }
  } catch {
    message = String(rawBody || "").slice(0, 300);
  }
  if (status === 401) {
    return "Airtable rejected the access token (expired or revoked). The Airtable plugin needs a new token in Hay.";
  }
  if (status === 403) {
    return (
      "The Airtable token is not allowed to do this. The business must add this base to the token " +
      "and give it the data.records:read, data.records:write and schema.bases:read scopes" +
      (type ? ` (${type}).` : ".")
    );
  }
  if (status === 429) {
    return "Airtable is rate limiting requests to this base. Wait about 30 seconds, then try again.";
  }
  const parts = [message, type].filter(Boolean);
  return parts.length
    ? `Airtable refused: ${parts.join(" ")}`
    : `Airtable answered HTTP ${status} with no details.`;
}

class AirtableApiError extends ToolError {
  constructor(method, path, status, rawBody, idempotent) {
    super(codeForHttpStatus(status, { idempotent }), providerMessage(status, rawBody), {
      details: { method, path, status },
    });
    this.name = "AirtableApiError";
    this.status = status;
  }
}

/**
 * Call the Airtable API and return the parsed JSON body.
 *
 * @param {string} method
 * @param {string} path - Starts with "/v0/".
 * @param {{ query?: Record<string, unknown>, body?: object, throttleKey?: string }} [options]
 *   Array query values are sent as repeated `key[]` params (Airtable's `fields[]`).
 */
async function airtableApi(method, path, { query, body, throttleKey = "meta" } = {}) {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) value.forEach((v) => url.searchParams.append(`${key}[]`, String(v)));
    else url.searchParams.set(key, String(value));
  }
  const headers = { Authorization: `Bearer ${token()}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const idempotent = method === "GET";

  let attempt = 0;
  while (true) {
    await throttle(throttleKey);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (idempotent && attempt < MAX_READ_RETRIES) {
        attempt += 1;
        await sleep(timing.backoffMs * attempt);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Airtable did not respond. Try again in a moment."
          : "Airtable did not confirm whether this change was saved. Look the row up with " +
              "airtable_find_records before trying again.",
        { details: { method, path, cause: err instanceof Error ? err.message : String(err) } },
      );
    }

    if (response.status >= 500 && idempotent && attempt < MAX_READ_RETRIES) {
      attempt += 1;
      await sleep(timing.backoffMs * attempt);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new AirtableApiError(method, path, response.status, text, idempotent);
    return text ? JSON.parse(text) : null;
  }
}

module.exports = { airtableApi, setTiming, AirtableApiError, BASE_URL };
