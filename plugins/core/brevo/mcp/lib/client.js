/**
 * Brevo API v3 client (native `fetch`, no axios).
 *
 * Docs: https://developers.brevo.com/docs/api-key-authentication
 *   base  https://api.brevo.com/v3   header  api-key: <key>
 * Rate limits: https://developers.brevo.com/docs/api-limits
 *   contacts and events: 10 requests/second (36,000/hour) on the general tier. CRM
 *   endpoints are not listed separately; they may fall under "all other endpoints"
 *   (100 requests/hour on the general tier), so the tools keep CRM calls few.
 *   Every response carries x-sib-ratelimit-limit / -remaining / -reset (seconds,
 *   https://developers.brevo.com/docs/limit-headers).
 * Errors: `{ code, message }`, e.g. `{ code: "document_not_found", message: "Contact does not exist" }`.
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   BREVO_API_KEY  the account's v3 API key
 *
 * Replay policy: a 429 was never processed, so any method may wait it out. A
 * transport error, timeout or 5xx may have been applied server-side (a re-POSTed
 * deal would be created twice), so only GETs are replayed; a failed write is
 * OUTCOME_UNKNOWN and the agent is told to check before trying again.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://api.brevo.com/v3";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
/** Longest rate-limit pause we wait out inside one tool call; beyond it we report RATE_LIMITED. */
const MAX_WAIT_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function apiKey() {
  const key = (process.env.BREVO_API_KEY || "").trim();
  if (!key) {
    throw toolError("INTERNAL", "The Brevo connection is not configured (missing API key).");
  }
  return key;
}

class BrevoApiError extends ToolError {
  constructor(method, path, status, body) {
    super(errorCode(method, status, body), providerMessage(status, body), {
      details: { method, path, status, ...(body?.code ? { brevoCode: body.code } : {}) },
    });
    this.name = "BrevoApiError";
    this.status = status;
    this.brevoCode = typeof body?.code === "string" ? body.code : null;
    this.brevoMessage = typeof body?.message === "string" ? body.message : null;
  }
}

/** Brevo reports some auth failures as 400 with code "unauthorized" / "permission_denied". */
function errorCode(method, status, body) {
  const code = String(body?.code || "").toLowerCase();
  if (code === "unauthorized" || code === "authentication failed") return "AUTH_FAILED";
  if (code === "permission_denied") return "SCOPE_MISSING";
  if (code === "document_not_found" || status === 404) return "NOT_FOUND";
  // 425 "account_in_process": the account is still being set up; nothing was applied.
  if (status === 425) return "PROVIDER_REFUSED";
  return codeForHttpStatus(status, { idempotent: method === "GET" });
}

/** The human part of a Brevo error, so the agent can relay the actual reason. */
function providerMessage(status, body) {
  const code = String(body?.code || "").toLowerCase();
  if (status === 401 || code === "unauthorized" || code === "authentication failed") {
    return (
      "Brevo rejected the API key (or blocked the IP address it came from). The plugin needs " +
      "to be reconnected in Hay; hand the conversation to the team."
    );
  }
  if (status === 403 || code === "permission_denied") {
    return "This Brevo API key is not allowed to do this. Hand the conversation to the team.";
  }
  if (status === 429) {
    return "Brevo is rate limiting requests. Try again in a moment.";
  }
  const message = typeof body?.message === "string" && body.message ? body.message : null;
  if (message) return `Brevo refused: ${message}`;
  return `Brevo answered HTTP ${status} with no details.`;
}

/** How long Brevo asks us to wait, in ms, or null when it does not say. */
function waitFor(response) {
  for (const name of ["x-sib-ratelimit-reset", "retry-after"]) {
    const seconds = Number(response.headers.get(name));
    if (Number.isFinite(seconds) && seconds >= 0 && response.headers.get(name) !== null) {
      return seconds * 1000;
    }
  }
  return null;
}

/**
 * Low-level request: returns `{ status, data }` (data is null for an empty body,
 * e.g. the 204 of PUT /contacts/{id}).
 *
 * @param {string} method
 * @param {string} path - Path under /v3 beginning with "/", e.g. "/contacts".
 * @param {{ query?: object, body?: unknown }} [options]
 */
async function brevoRequest(method, path, { query, body } = {}) {
  const url = new URL(BASE_URL + path);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  const headers = { "api-key": apiKey(), Accept: "application/json" };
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
      throw networkFailure(method, path, err);
    }

    if (response.status === 429 && attempt < MAX_RETRIES) {
      const asked = waitFor(response);
      const wait = asked ?? Math.pow(2, attempt + 1) * 400;
      if (wait <= MAX_WAIT_MS) {
        attempt += 1;
        await sleep(wait);
        continue;
      }
    } else if (response.status >= 500 && method === "GET" && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(Math.pow(2, attempt) * 400);
      continue;
    }

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text.slice(0, 300) };
      }
    }
    if (!response.ok) throw new BrevoApiError(method, path, response.status, data);
    return { status: response.status, data };
  }
}

function networkFailure(method, path, err) {
  const idempotent = method === "GET";
  return toolError(
    codeForNetworkFailure({ idempotent }),
    idempotent
      ? "Brevo did not respond. Try again in a moment."
      : "Brevo did not confirm whether this change went through. Check the contact with " +
          "brevo_get_contact before trying again.",
    { details: { method, path, cause: err?.message || String(err) } },
  );
}

/** Call the API and return the parsed JSON body. */
async function brevoApi(method, path, options) {
  return (await brevoRequest(method, path, options)).data;
}

module.exports = { brevoApi, brevoRequest, BrevoApiError, BASE_URL };
