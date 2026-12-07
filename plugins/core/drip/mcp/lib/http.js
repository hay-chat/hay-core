/**
 * One request helper for the Drip REST API v2 (native `fetch`).
 * https://developer.drip.com/#authentication
 *
 * Auth: the API token as the username of HTTP Basic auth, empty password.
 * Every path is relative to the account: https://api.getdrip.com/v2/:account_id
 *
 * Retry policy: a 429 is retried for any method (Drip refused it, e.g. "Too many
 * concurrent requests for the same subscriber"), honouring Retry-After up to
 * 5 s. A 5xx or network failure is retried for GET only: a write that failed
 * that way may have been applied, so it becomes OUTCOME_UNKNOWN.
 *
 * Every failure is a ToolError (@hay/plugin-sdk/tool-errors). DripApiError keeps
 * the HTTP status; details carry the path, never credentials.
 *
 * Env (injected by the plugin worker, read at call time):
 *   DRIP_API_TOKEN   the merchant's API token
 *   DRIP_ACCOUNT_ID  the numeric account ID
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://api.getdrip.com/v2";
// Drip asks for a User-Agent naming the integration; kept neutral on purpose.
const USER_AGENT = "drip-support-integration/1.0";
const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The human messages in a Drip error body: `{ errors: [{ code, attribute,
 * message }] }` (validation, 403, 404) or `{ message }` (429).
 * https://developer.drip.com/#errors
 */
function parseErrorBody(rawBody) {
  let parsed;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    return [];
  }
  const out = [];
  const errors = Array.isArray(parsed?.errors) ? parsed.errors : [];
  for (const e of errors) {
    if (!e || typeof e !== "object") continue;
    const text = typeof e.message === "string" && e.message ? e.message : e.code;
    if (typeof text === "string" && text) out.push(text);
  }
  if (!out.length && typeof parsed?.message === "string") out.push(parsed.message);
  return out.filter((m, i) => out.indexOf(m) === i).slice(0, 5);
}

function describe(status) {
  if (status === 401) {
    return (
      "Drip rejected the API token (it was reset or the user was removed). The merchant needs " +
      "to paste a current API token in the Drip plugin settings."
    );
  }
  if (status === 429) {
    return (
      "Drip is limiting requests (3,600 an hour per account, or several changes to the same " +
      "subscriber at once). Try again later."
    );
  }
  return null;
}

class DripApiError extends ToolError {
  constructor({ path, status, rawBody, idempotent }) {
    const messages = parseErrorBody(rawBody);
    const special =
      describe(status) ||
      (status >= 500 && !idempotent
        ? `Drip failed (HTTP ${status}) and the change may still have been saved. Check the ` +
          "subscriber with drip_find_subscriber before trying again."
        : null);
    const message =
      special ||
      (messages.length ? `Drip refused: ${messages.join(" — ")}` : `Drip answered HTTP ${status}.`);
    super(codeForHttpStatus(status, { idempotent }), message, { details: { path, status } });
    this.name = "DripApiError";
    this.status = status;
  }
}

function credentials(env = process.env) {
  const token = (env.DRIP_API_TOKEN || "").trim();
  const account = (env.DRIP_ACCOUNT_ID || "").trim();
  if (!token || !account) {
    throw toolError(
      "INTERNAL",
      "Drip is not connected for this account (API token or account ID missing).",
    );
  }
  return { token, account };
}

/**
 * Send one request to /v2/:account_id{path} and return the parsed JSON body
 * (null when empty, e.g. 204 No Content).
 *
 * @param {string} method
 * @param {string} path  Account-relative path, already escaped, e.g. "/subscribers/ana%40x.com"
 * @param {{ query?: Record<string, unknown>, body?: unknown }} [options]
 */
async function drip(method, path, { query, body } = {}) {
  const { token, account } = credentials();
  const url = new URL(`${BASE_URL}/${encodeURIComponent(account)}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "")
      url.searchParams.set(key, String(value));
  }
  const idempotent = method === "GET";
  const init = {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${token}:`).toString("base64")}`,
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Drip did not respond. Try again in a moment."
          : "Drip did not answer, so it is unknown whether the change was saved. Check the " +
              "subscriber with drip_find_subscriber before trying again.",
        { details: { path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      await sleep(
        response.status === 429 && retryAfter > 0
          ? Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS)
          : Math.pow(2, attempt) * 400,
      );
      continue;
    }

    const text = await response.text();
    if (!response.ok) {
      throw new DripApiError({ path, status: response.status, rawBody: text, idempotent });
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw toolError(
        idempotent ? "PROVIDER_DOWN" : "OUTCOME_UNKNOWN",
        "Drip returned a response that is not JSON.",
        { details: { path, status: response.status } },
      );
    }
  }
}

module.exports = { BASE_URL, USER_AGENT, drip, DripApiError, parseErrorBody };
