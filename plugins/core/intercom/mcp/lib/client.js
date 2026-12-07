/**
 * Intercom REST client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   INTERCOM_ACCESS_TOKEN  OAuth access token or a private app's access token
 *   INTERCOM_REGION        "us" (default), "eu" or "au": where the workspace is hosted
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; IntercomApiError
 * also keeps the HTTP `status` and Intercom's error `providerCode`.
 *
 * Retries: a 429 is retried for any method (Intercom refused it, nothing was
 * applied). Network errors and 5xx are retried for GET only: a write that timed
 * out may have gone through, so it is OUTCOME_UNKNOWN instead.
 *
 * @see https://developers.intercom.com/docs/references/rest-api/api.intercom.io (API 2.18)
 * @see https://developers.intercom.com/docs/references/rest-api/errors/rate-limiting
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

/** Regional API hosts (API reference, "Servers"). */
const BASE_URLS = {
  us: "https://api.intercom.io",
  eu: "https://api.eu.intercom.io",
  au: "https://api.au.intercom.io",
};
/** Latest version in the published OpenAPI descriptions (intercom/Intercom-OpenAPI). */
const API_VERSION = "2.18";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RATE_LIMIT_WAIT_MS = 10000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function baseUrl() {
  const region = (process.env.INTERCOM_REGION || "us").trim().toLowerCase();
  return BASE_URLS[region] || BASE_URLS.us;
}

function requestHeaders(hasBody) {
  const token = (process.env.INTERCOM_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError(
      "INTERNAL",
      "The Intercom connection is not configured (missing access token).",
    );
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "Intercom-Version": API_VERSION,
  };
  if (hasBody) headers["Content-Type"] = "application/json";
  return headers;
}

class IntercomApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    const parsed = parseErrorBody(rawBody);
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      providerMessage(status, parsed, method === "GET"),
      { details: { method, path, status, ...(parsed.code ? { providerCode: parsed.code } : {}) } },
    );
    this.name = "IntercomApiError";
    this.status = status;
    this.providerCode = parsed.code;
  }
}

/** `{ type: "error.list", errors: [{ code, message, data? }] }` → first code, all messages. */
function parseErrorBody(rawBody) {
  if (!rawBody) return { code: null, messages: [], permissions: [] };
  try {
    const body = JSON.parse(rawBody);
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    return {
      code: typeof errors[0]?.code === "string" ? errors[0].code : null,
      messages: errors
        .map((e) => e?.message)
        .filter((m) => typeof m === "string" && m)
        .filter((m, i, all) => all.indexOf(m) === i),
      permissions: errors.flatMap((e) =>
        Array.isArray(e?.data?.required_permissions) ? e.data.required_permissions : [],
      ),
    };
  } catch {
    // An HTML error page says nothing useful to the agent.
    return { code: null, messages: [], permissions: [] };
  }
}

function providerMessage(status, { messages, permissions }, idempotent) {
  if (status === 401) {
    return (
      "Intercom rejected the access token (it was revoked, regenerated or the app was " +
      "uninstalled). The merchant needs to reconnect Intercom in the plugin settings."
    );
  }
  if (status === 403) {
    const needs = permissions.length ? ` It needs: ${permissions.join(", ")}.` : "";
    return (
      "The Intercom connection is not allowed to do this (missing permission, a plan that " +
      `lacks the feature, or a conversation outside the connected teammate's access).${needs}`
    );
  }
  if (status === 429) {
    return "Intercom is limiting requests right now. Try again in a few seconds.";
  }
  if (status >= 500 && !idempotent) {
    return (
      `Intercom failed (HTTP ${status}) while making the change, so it may or may not have ` +
      "been applied. Check the conversation in Intercom before trying again."
    );
  }
  if (messages.length) return `Intercom refused: ${messages.join(" — ")}`;
  return `Intercom answered HTTP ${status}.`;
}

function rateLimitWait(response, attempt) {
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (reset > 0) {
    const ms = reset * 1000 - Date.now();
    if (ms > 0) return Math.min(ms, MAX_RATE_LIMIT_WAIT_MS);
  }
  return Math.pow(2, attempt) * 500;
}

/**
 * Call the Intercom API and return the parsed JSON body (null for an empty body).
 *
 * @param {"GET"|"POST"|"PUT"|"DELETE"} method
 * @param {string} path - beginning with "/", e.g. "/contacts/search"
 * @param {{ query?: Record<string, unknown>, body?: unknown }} [options]
 */
async function intercom(method, path, { query, body } = {}) {
  const idempotent = method === "GET";
  const headers = requestHeaders(body !== undefined);
  const url = new URL(baseUrl() + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  const init = {
    method,
    headers,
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
          ? "Intercom did not respond. Try again in a moment."
          : "Intercom did not respond, so it is unknown whether the change was made. Check " +
              "the conversation in Intercom before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(
        response.status === 429 ? rateLimitWait(response, attempt) : Math.pow(2, attempt) * 400,
      );
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new IntercomApiError(method, path, response.status, text);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw toolError("PROVIDER_DOWN", "Intercom returned a response that is not JSON.", {
        details: { method, path, status: response.status },
      });
    }
  }
}

module.exports = { intercom, IntercomApiError, BASE_URLS, API_VERSION };
