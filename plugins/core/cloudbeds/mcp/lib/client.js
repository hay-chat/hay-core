/**
 * Cloudbeds API client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require the
 * module without credentials):
 *   CLOUDBEDS_ACCESS_TOKEN  OAuth access token or property API key (`cbat_…`).
 *                           Both go in `Authorization: Bearer`.
 *   CLOUDBEDS_PROPERTY_ID   Optional property id; sent as `propertyID` and in the
 *                           `X-PROPERTY-ID` header (multi-island routing).
 *
 * API v1.3 (https://developers.cloudbeds.com/reference/tech-specs):
 *   base https://api.cloudbeds.com/api/v1.3/{method}; GET takes a query string,
 *   POST and PUT take application/x-www-form-urlencoded; JSON responses.
 *   Most failures arrive as HTTP 200 with `{ success: false, message }`
 *   (https://developers.cloudbeds.com/docs/common-api-errors-in-progress).
 *   Rate limit: 10 requests per second; 429 carries Retry-After.
 * API v2 paths (e.g. /smart-policies/v1/...) live on the same host without the
 * /api/v1.3 prefix: pass them with `{ v2: true }`.
 *
 * 429 means the request was not processed, so it is retried for any method;
 * 5xx and network errors are retried for GETs only: a write that timed out may
 * have gone through, so it is reported as OUTCOME_UNKNOWN instead.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const HOST = "https://api.cloudbeds.com";
const V1 = "/api/v1.3";
const MAX_RETRIES = 3;
const MAX_RETRY_AFTER_MS = 5000;
const DEFAULT_TIMEOUT_MS = 30000;

/** Waits between retries; tests replace `timing.sleep` to run instantly. */
const timing = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The property found at run time when none is configured (see lib/property.js). */
const resolved = { propertyId: "" };

/** Remember the property a single-property key belongs to (or clear it with ""). */
function setPropertyId(id) {
  resolved.propertyId = String(id || "").trim();
}

function connection() {
  const token = (process.env.CLOUDBEDS_ACCESS_TOKEN || "").trim().replace(/^Bearer\s+/i, "");
  if (!token) {
    throw toolError("INTERNAL", "The Cloudbeds connection is not configured (no credentials).");
  }
  const propertyId = (process.env.CLOUDBEDS_PROPERTY_ID || "").trim() || resolved.propertyId;
  return { token, propertyId };
}

const AUTH_MESSAGE =
  "Cloudbeds rejected the connection (the app was disconnected in Cloudbeds, the API key was " +
  "removed, or the user who connected it is no longer active). The hotel needs to reconnect " +
  "Cloudbeds in the plugin settings; hand off to the team for now.";

class CloudbedsApiError extends ToolError {
  constructor(code, message, { status, path, notFound = false }) {
    super(code, message, { details: { path, status } });
    this.name = "CloudbedsApiError";
    this.status = status;
    this.notFound = notFound;
  }
}

/** The human part of a Cloudbeds error body (`message`, `error_description`, `detail`). */
function providerError(body) {
  if (!body || typeof body !== "object") return "";
  for (const key of ["message", "error_description", "detail", "error"]) {
    if (typeof body[key] === "string" && body[key].trim()) return body[key].trim();
  }
  return "";
}

const NOT_FOUND_TEXT = /not found|does not exist|invalid reservation|no reservation/i;
const AUTH_TEXT =
  /access[_ ]denied|unauthori[sz]ed|not active anymore|invalid token|token (has )?expired/i;
const PROPERTY_TEXT = /property id'?s? match|invalid status/i;

/** Map an HTTP error or a `success: false` answer to a ToolError. */
function errorFor({ status, body, path, idempotent }) {
  const detail = providerError(body);
  if (status === 401 || (status === 200 && AUTH_TEXT.test(detail))) {
    return new CloudbedsApiError("AUTH_FAILED", AUTH_MESSAGE, { status, path });
  }
  if (status === 403) {
    return new CloudbedsApiError(
      "SCOPE_MISSING",
      "Cloudbeds does not allow this with the current connection (a permission scope is " +
        "missing). The hotel needs to reconnect Cloudbeds with the scopes listed in the " +
        "plugin's setup guide; hand off to the team for now.",
      { status, path },
    );
  }
  if (status === 404 || (status === 200 && NOT_FOUND_TEXT.test(detail))) {
    return new CloudbedsApiError(
      "NOT_FOUND",
      `Cloudbeds found nothing${detail ? ` (${detail})` : ""}.`,
      { status, path, notFound: true },
    );
  }
  if (status === 200 && PROPERTY_TEXT.test(detail)) {
    return new CloudbedsApiError(
      "INTERNAL",
      `Cloudbeds refused the property (${detail}). The Property ID in the plugin settings may ` +
        "be wrong or the property is no longer active: hand off to the team.",
      { status, path },
    );
  }
  if (status === 429) {
    return new CloudbedsApiError(
      "RATE_LIMITED",
      "Cloudbeds is limiting requests right now. Try again in a moment.",
      { status, path },
    );
  }
  if (status >= 500) {
    return new CloudbedsApiError(
      codeForHttpStatus(status, { idempotent }),
      idempotent
        ? "Cloudbeds is not answering properly right now. Try again in a moment."
        : `Cloudbeds failed (HTTP ${status}) while saving; the change may or may not have been ` +
            "made. Look the reservation up again before trying anything else.",
      { status, path },
    );
  }
  // A 4xx or a `success: false` refusal: Cloudbeds' own words say why.
  return new CloudbedsApiError(
    status === 200 ? "PROVIDER_REFUSED" : codeForHttpStatus(status, { idempotent }),
    detail ? `Cloudbeds refused: ${detail}` : `Cloudbeds answered HTTP ${status}.`,
    { status, path },
  );
}

/**
 * Form encoding with PHP-style brackets, as Cloudbeds reads arrays and objects:
 * `{ rooms: [{ roomTypeID: 1 }] }` → `rooms[0][roomTypeID]=1`.
 */
function formEncode(body) {
  const params = new URLSearchParams();
  const add = (key, value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => add(`${key}[${i}]`, item));
    } else if (typeof value === "object") {
      for (const [k, v] of Object.entries(value)) add(`${key}[${k}]`, v);
    } else if (typeof value === "boolean") {
      params.append(key, value ? "true" : "false");
    } else {
      params.append(key, String(value));
    }
  };
  for (const [key, value] of Object.entries(body || {})) add(key, value);
  return params.toString();
}

function retryWait(response, attempt) {
  const retryAfter = Number(response.headers.get("retry-after"));
  if (response.status === 429 && retryAfter > 0) {
    return Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
  }
  return Math.pow(2, attempt) * 250;
}

/**
 * Call Cloudbeds and return the parsed body.
 *
 * @param {"GET"|"POST"|"PUT"} method
 * @param {string} path - a v1.3 method ("/getReservation") or, with `v2`, a full v2 path.
 * @param {{ query?: Record<string, unknown>, body?: object, v2?: boolean, timeoutMs?: number }} [options]
 */
async function cbRequest(method, path, { query, body, v2 = false, timeoutMs } = {}) {
  const { token, propertyId } = connection();
  const url = new URL(HOST + (v2 ? path : V1 + path));
  // v1.3 methods take the property as a parameter (in the form body for writes);
  // v2 reads the header only.
  const withProperty = !v2 && propertyId;
  const params =
    withProperty && body === undefined ? { propertyID: propertyId, ...query } : { ...query };
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  const idempotent = method === "GET";
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (propertyId) headers["X-PROPERTY-ID"] = propertyId;
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = formEncode(withProperty ? { propertyID: propertyId, ...body } : body);
  }

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs || DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await timing.sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Cloudbeds did not respond. Try again in a moment."
          : "Cloudbeds did not respond while saving; the change may or may not have been made. " +
              "Look the reservation up again before trying anything else.",
        { details: { path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await timing.sleep(retryWait(response, attempt));
      continue;
    }

    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      if (response.ok) {
        throw toolError(
          idempotent ? "PROVIDER_DOWN" : "OUTCOME_UNKNOWN",
          "Cloudbeds returned a response that is not JSON.",
          { details: { path, status: response.status } },
        );
      }
    }
    if (!response.ok) {
      throw errorFor({ status: response.status, body: parsed, path, idempotent });
    }
    if (parsed && parsed.success === false) {
      throw errorFor({ status: 200, body: parsed, path, idempotent });
    }
    return parsed;
  }
}

const cbGet = (path, query, options) => cbRequest("GET", path, { query, ...options });
const cbPost = (path, body) => cbRequest("POST", path, { body });
const cbPut = (path, body) => cbRequest("PUT", path, { body });

module.exports = {
  cbRequest,
  cbGet,
  cbPost,
  cbPut,
  formEncode,
  setPropertyId,
  CloudbedsApiError,
  timing,
};
