/**
 * monday.com GraphQL client (native `fetch`).
 *
 * Docs:
 *   Endpoint + auth: https://developer.monday.com/api-reference/docs/authentication
 *     POST https://api.monday.com/v2, JSON body { query, variables }. A personal
 *     API token goes in `Authorization` as is (no "Bearer"); an OAuth 2.1 access
 *     token as `Authorization: Bearer <token>`
 *     (https://developer.monday.com/apps/docs/oauth-2-1).
 *   Versioning: https://developer.monday.com/api-reference/docs/api-versioning
 *     `API-Version` header; calls without it will be refused once monday drops
 *     the default, so it is always sent.
 *   Errors: https://developer.monday.com/api-reference/docs/errors
 *     Application errors answer HTTP 200 with `errors[].extensions.code`;
 *     transport errors use 4xx/5xx. Older bodies use top-level `error_code`.
 *   Rate limits: https://developer.monday.com/api-reference/docs/rate-limits
 *     Complexity budget per minute, minute/concurrency/IP/daily limits. Every
 *     rate-limit error carries `retry_in_seconds` (in `extensions` since
 *     2025-04, see migrating-to-version-2025-04) and a `Retry-After` header.
 *
 * Every query is a constant document; values travel only in `variables`, never
 * spliced into the query text (no GraphQL injection).
 *
 * Env (read at call time so tests can require the module without it):
 *   MONDAY_ACCESS_TOKEN  OAuth access token, or
 *   MONDAY_API_TOKEN     personal API token
 *   MONDAY_API_VERSION   e.g. "2026-10" (default below)
 *
 * Replay policy: a rate-limited request was refused before it ran, so it is
 * retried once for any operation when monday asks for a short wait (up to
 * `timing.maxWaitMs`); a longer wait becomes RATE_LIMITED with the seconds to
 * wait. Network errors and 5xx are retried for queries only: a re-sent mutation
 * could create the item twice.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_URL = "https://api.monday.com/v2";
const DEFAULT_API_VERSION = "2026-10";
const MAX_READ_RETRIES = 2;
const TIMEOUT_MS = 30000;

const timing = { maxWaitMs: 10000, backoffMs: 500 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tests: short waits. */
function setTiming(overrides) {
  Object.assign(timing, overrides);
}

const RATE_LIMIT_CODES = new Set([
  "COMPLEXITY_BUDGET_EXHAUSTED",
  "ComplexityException",
  "complexityBudgetExhausted",
  "FIELD_LIMIT_EXCEEDED",
  "RATE_LIMIT_EXCEEDED",
  "Rate Limit Exceeded",
  "maxConcurrencyExceeded",
  "IP_RATE_LIMIT_EXCEEDED",
]);
const NOT_FOUND_CODES = new Set([
  "ResourceNotFoundException",
  "InvalidBoardIdException",
  "InvalidItemIdException",
  "ItemNotFoundException",
]);
const BAD_INPUT_CODES = new Set([
  "ColumnValueException",
  "InvalidColumnIdException",
  "InvalidGroupIdException",
  "ItemNameTooLongException",
  "CorrectedValueException",
  "InvalidArgumentException",
  "ItemsLimitationException",
  "GRAPHQL_VALIDATION_FAILED",
  "REQUEST_MAX_COMPLEXITY_EXCEEDED",
  "maxComplexityExceeded",
]);
const SCOPE_CODES = new Set([
  "UserUnauthorizedException",
  "USER_ACCESS_DENIED",
  "missingRequiredPermissions",
]);
const AUTH_CODES = new Set(["Unauthorized", "OAUTH21_TOKEN_REQUIRED", "INVALID_TOKEN"]);

function authorization() {
  const access = (process.env.MONDAY_ACCESS_TOKEN || "").trim();
  if (access) return `Bearer ${access}`;
  const personal = (process.env.MONDAY_API_TOKEN || "").trim();
  if (personal) return personal;
  throw toolError("INTERNAL", "The monday.com connection is not configured (missing token).");
}

const apiVersion = () => (process.env.MONDAY_API_VERSION || "").trim() || DEFAULT_API_VERSION;

const isMutation = (query) => /^\s*mutation\b/.test(query);

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** The first error of a monday body, normalised: `{ code, message, status, retryIn }`. */
function firstError(body) {
  if (!body || typeof body !== "object") return null;
  if (Array.isArray(body.errors) && body.errors.length) {
    const err = body.errors[0] || {};
    const ext = err.extensions || {};
    return {
      code: String(ext.code || ext.error_code || ""),
      message: String(err.message || ext.message || ""),
      status: Number(ext.status_code) || null,
      retryIn: numberOrNull(ext.retry_in_seconds),
      data: ext.error_data,
    };
  }
  if (body.error_code || body.error_message || body.errors) {
    return {
      code: String(body.error_code || ""),
      message: String(body.error_message || body.errors || ""),
      status: Number(body.status_code) || null,
      retryIn: numberOrNull(body.retry_in_seconds),
      data: body.error_data,
    };
  }
  return null;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Seconds monday asks us to wait: body field, then Retry-After, then "reset in N seconds". */
function retrySeconds(err, response) {
  if (err && err.retryIn !== null && err.retryIn !== undefined) return err.retryIn;
  const header = response && response.headers && response.headers.get("retry-after");
  const fromHeader = numberOrNull(header);
  if (fromHeader !== null) return fromHeader;
  const match = err && /reset in (\d+) seconds?/i.exec(err.message);
  return match ? Number(match[1]) : null;
}

function isRateLimit(err, status) {
  if (status === 429) return true;
  if (!err) return false;
  return (
    RATE_LIMIT_CODES.has(err.code) ||
    err.status === 429 ||
    /rate limit|concurrency limit/i.test(err.message)
  );
}

const isDailyLimit = (err) => Boolean(err) && err.code === "DAILY_LIMIT_EXCEEDED";

function rateLimitedError(seconds, details) {
  const wait = seconds === null ? "a minute" : `${Math.ceil(seconds)} seconds`;
  return toolError(
    "RATE_LIMITED",
    `monday.com is rate limiting this account. Wait ${wait}, then try again; tell the customer ` +
      "you are checking and will come back to them.",
    { details: { ...details, retryInSeconds: seconds } },
  );
}

/** Map a monday error (HTTP or GraphQL) to a ToolError. */
function mondayError(err, httpStatus, idempotent, details) {
  const code = err ? err.code : "";
  const text = err && err.message ? err.message.slice(0, 300) : "";
  const info = { ...details, httpStatus, mondayCode: code || undefined };
  if (httpStatus === 401 || AUTH_CODES.has(code)) {
    return toolError(
      "AUTH_FAILED",
      "monday.com rejected the connection (token expired, revoked or app uninstalled). The " +
        "business must reconnect monday.com in the Hay plugin settings.",
      { details: info },
    );
  }
  if (SCOPE_CODES.has(code) || httpStatus === 403) {
    return toolError(
      "SCOPE_MISSING",
      "The connected monday.com user is not allowed to do this on that board. Hand the request " +
        "to the team." + (text ? ` (monday.com: ${text})` : ""),
      { details: info },
    );
  }
  if (NOT_FOUND_CODES.has(code)) {
    return toolError("NOT_FOUND", `monday.com could not find it${text ? `: ${text}` : "."}`, {
      details: info,
    });
  }
  if (BAD_INPUT_CODES.has(code) || /^Parse error/i.test(text)) {
    return toolError("BAD_INPUT", `monday.com refused the values: ${text || code}`, {
      details: { ...info, errorData: err && err.data },
    });
  }
  if (isDailyLimit(err)) {
    return toolError(
      "RATE_LIMITED",
      "The monday.com account used up its daily API calls (they reset at midnight UTC). Hand the " +
        "request to the team.",
      { retryable: false, details: info },
    );
  }
  const status = httpStatus >= 400 ? httpStatus : err && err.status ? err.status : 0;
  const mapped = status ? codeForHttpStatus(status, { idempotent }) : "PROVIDER_REFUSED";
  if (mapped === "OUTCOME_UNKNOWN") return outcomeUnknown(info);
  return new ToolError(
    mapped,
    text ? `monday.com refused: ${text}` : `monday.com answered HTTP ${httpStatus} with no details.`,
    { details: info },
  );
}

function outcomeUnknown(details) {
  return toolError(
    "OUTCOME_UNKNOWN",
    "monday.com did not confirm whether this change was saved. Look the item up with " +
      "monday_get_item before trying again.",
    { details },
  );
}

/**
 * Run a GraphQL document and return its `data`.
 *
 * @param {string} query - Constant GraphQL document (`query …` or `mutation …`).
 * @param {Record<string, unknown>} [variables]
 * @param {{ operation?: string }} [options] - `operation` names the call in error details.
 */
async function monday(query, variables = {}, { operation = "monday" } = {}) {
  const idempotent = !isMutation(query);
  const headers = {
    Authorization: authorization(),
    "API-Version": apiVersion(),
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const payload = JSON.stringify({ query, variables });
  const details = { operation };

  let attempt = 0;
  let rateRetried = false;
  while (true) {
    let response;
    try {
      response = await fetch(API_URL, {
        method: "POST",
        headers,
        body: payload,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (cause) {
      if (idempotent && attempt < MAX_READ_RETRIES) {
        attempt += 1;
        await sleep(timing.backoffMs * attempt);
        continue;
      }
      if (!idempotent) throw outcomeUnknown(details);
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        "monday.com did not respond. Try again in a moment.",
        { details: { ...details, cause: cause instanceof Error ? cause.message : String(cause) } },
      );
    }

    const body = parseJson(await response.text());
    const err = firstError(body);

    if (isRateLimit(err, response.status) && !isDailyLimit(err)) {
      const seconds = retrySeconds(err, response);
      const waitMs = (seconds === null ? 1 : seconds) * 1000;
      if (!rateRetried && waitMs <= timing.maxWaitMs) {
        rateRetried = true;
        await sleep(Math.min(waitMs, timing.maxWaitMs));
        continue;
      }
      throw rateLimitedError(seconds, { ...details, mondayCode: err ? err.code : undefined });
    }

    if (response.status >= 500 && idempotent && attempt < MAX_READ_RETRIES) {
      attempt += 1;
      await sleep(timing.backoffMs * attempt);
      continue;
    }

    if (!response.ok || err) throw mondayError(err, response.status, idempotent, details);
    if (!body || typeof body !== "object" || !body.data) {
      throw idempotent
        ? toolError("PROVIDER_DOWN", "monday.com sent an empty answer. Try again in a moment.", {
            details,
          })
        : outcomeUnknown(details);
    }
    return body.data;
  }
}

module.exports = { monday, setTiming, API_URL, DEFAULT_API_VERSION };
