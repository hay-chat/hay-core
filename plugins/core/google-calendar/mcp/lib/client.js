/**
 * Google Calendar API v3 client (native `fetch`, no googleapis dependency).
 *
 * Env (set by the plugin worker; read per call so tests can require this module
 * without credentials):
 *   GOOGLE_CALENDAR_ACCESS_TOKEN  OAuth access token (core refreshes it; the
 *                                 worker respawns this server when it changes)
 *
 * Every failure is a ToolError (@hay/plugin-sdk/tool-errors). Replay policy: a
 * 429, or a 403 whose reason is a rate limit, was never processed, so any
 * method may retry it. A network error or 5xx may have been applied, so only
 * idempotent requests (GET, and the freeBusy query, which only reads) are
 * replayed; a write gets OUTCOME_UNKNOWN.
 *
 * @see https://developers.google.com/workspace/calendar/api/v3/reference
 * @see https://developers.google.com/workspace/calendar/api/guides/errors
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://www.googleapis.com/calendar/v3";
const MAX_RETRIES = 3;
const TIMEOUT_MS = 20_000;
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

/** Backoff base; tests set it to 0. */
const timing = { baseMs: 250 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function token() {
  const value = (process.env.GOOGLE_CALENDAR_ACCESS_TOKEN || "").trim();
  if (!value) {
    throw toolError(
      "AUTH_FAILED",
      "Google Calendar is not connected. Reconnect it in the plugin settings.",
    );
  }
  return value;
}

/** `{ message, reason }` from Google's error body `{ error: { message, errors: [{ reason }] } }`. */
function googleError(text) {
  try {
    const err = JSON.parse(text)?.error;
    return {
      message: typeof err?.message === "string" ? err.message : "",
      reason: err?.errors?.[0]?.reason || err?.status || "",
    };
  } catch {
    return { message: String(text || "").slice(0, 200), reason: "" };
  }
}

/** The ToolError for a failed response (after any retries). */
function errorFor(status, text, { method, path, idempotent }) {
  const { message, reason } = googleError(text);
  const details = { method, path, status, ...(reason ? { reason } : {}) };
  if (status === 401) {
    return toolError(
      "AUTH_FAILED",
      "Google rejected the Calendar connection. Reconnect Google Calendar in the plugin settings.",
      { details },
    );
  }
  if (status === 429 || (status === 403 && RATE_LIMIT_REASONS.has(reason))) {
    return toolError("RATE_LIMITED", "Google Calendar is busy. Try again in a minute.", {
      details,
    });
  }
  if (status === 403 && reason === "quotaExceeded") {
    return toolError(
      "RATE_LIMITED",
      "This Google calendar reached its daily usage limit. Try again later or hand the " +
        "conversation to the team.",
      { details },
    );
  }
  if (status === 403 && /scope|insufficientPermissions/i.test(`${reason} ${message}`)) {
    return toolError(
      "SCOPE_MISSING",
      "The Google connection is missing a permission. Reconnect Google Calendar and approve " +
        "every permission on Google's screen.",
      { details },
    );
  }
  if (status === 403) {
    return toolError(
      "SCOPE_MISSING",
      "The connected Google account may not change this calendar. Use a calendar it owns, or " +
        "reconnect with the calendar's owner.",
      { details },
    );
  }
  if (status === 404 || status === 410) {
    return toolError("NOT_FOUND", "Google Calendar could not find that calendar or appointment.", {
      details,
    });
  }
  if (status === 400) {
    return toolError(
      "BAD_INPUT",
      `Google Calendar refused the request: ${message || "bad request"}`,
      {
        details,
      },
    );
  }
  if (status >= 500) {
    return idempotent
      ? toolError("PROVIDER_DOWN", "Google Calendar did not answer. Try again in a moment.", {
          details,
        })
      : toolError(
          "OUTCOME_UNKNOWN",
          "Google Calendar failed while saving. It may still have gone through: check the " +
            "customer's appointments with list_bookings before trying again.",
          { details },
        );
  }
  return toolError("PROVIDER_REFUSED", `Google Calendar refused: ${message || `HTTP ${status}`}`, {
    details,
  });
}

/**
 * Call the Calendar API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path  beginning with "/", e.g. "/freeBusy"
 * @param {{ query?: Record<string, unknown>, body?: object, idempotent?: boolean }} [options]
 *   `query` values may be arrays (repeated params). `idempotent` defaults to GET.
 */
async function gcal(method, path, { query, body, idempotent = method === "GET" } = {}) {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(v));
  }
  const headers = { Authorization: `Bearer ${token()}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 0; ; attempt += 1) {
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
        await sleep(2 ** attempt * timing.baseMs);
        continue;
      }
      throw idempotent
        ? toolError("PROVIDER_DOWN", "Google Calendar did not respond. Try again in a moment.", {
            details: { method, path, cause: err?.message || String(err) },
          })
        : toolError(
            "OUTCOME_UNKNOWN",
            "Google Calendar did not confirm the change. It may still have gone through: check " +
              "the customer's appointments with list_bookings before trying again.",
            { details: { method, path, cause: err?.message || String(err) } },
          );
    }

    const text = await response.text();
    if (response.ok) return text ? JSON.parse(text) : null;

    const { reason } = googleError(text);
    const rateLimited =
      response.status === 429 || (response.status === 403 && RATE_LIMIT_REASONS.has(reason));
    const retryable = rateLimited || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const backoff = 2 ** attempt * timing.baseMs;
      await sleep(
        retryAfter > 0 && timing.baseMs > 0 ? Math.min(retryAfter * 1000, 5000) : backoff,
      );
      continue;
    }
    throw errorFor(response.status, text, { method, path, idempotent });
  }
}

module.exports = { gcal, errorFor, timing, BASE_URL };
