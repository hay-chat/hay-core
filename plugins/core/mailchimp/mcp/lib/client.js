/**
 * Mailchimp Marketing API v3 client (native `fetch`, no axios).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   MAILCHIMP_ACCESS_TOKEN  OAuth access token, or an API key ("<key>-us6")
 *   MAILCHIMP_DC            data center ("us6"); every account lives in one
 *
 * Requests go to `https://<dc>.api.mailchimp.com/3.0`. The docs now show
 * `https://api.mailchimp.com/3.0` as the root, but that host answers "The API
 * key provided is linked to a different datacenter" (403) for accounts outside
 * its default data center (checked 2026-12-07), so the plugin keeps resolving
 * the data center: from the API key's suffix, or from OAuth's metadata endpoint
 * (see src/connection.ts). Both credentials are sent as `Authorization: Bearer`.
 *
 * Every failure is a ToolError (@hay/plugin-sdk/tool-errors); MailchimpApiError
 * also keeps the HTTP `status` and the problem-document `title`. Error bodies
 * are RFC 7807 problem documents: `{ type, title, status, detail, errors?: [{ field, message }] }`.
 *
 * Replay policy: 429 was never processed (Mailchimp allows 10 simultaneous
 * connections per user), so any method may retry, honouring Retry-After. A
 * transport error, timeout or 5xx may have been applied, so only GETs are replayed.
 *
 * @see https://mailchimp.com/developer/marketing/api-concepts/authentication/
 * @see https://mailchimp.com/developer/marketing/api-concepts/errors/
 * @see https://mailchimp.com/developer/marketing/api-concepts/rate-limits-and-timeouts/
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
const DC_PATTERN = /^[a-z]{2,4}\d{1,3}$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `https://<dc>.api.mailchimp.com/3.0`, from MAILCHIMP_DC. */
function baseUrl() {
  const dc = (process.env.MAILCHIMP_DC || "").trim().toLowerCase();
  if (!DC_PATTERN.test(dc)) {
    throw toolError(
      "INTERNAL",
      "The Mailchimp connection is not configured (unknown data center). Reconnect Mailchimp in Hay.",
    );
  }
  return `https://${dc}.api.mailchimp.com/3.0`;
}

function authHeader() {
  const token = (process.env.MAILCHIMP_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError("INTERNAL", "The Mailchimp connection is not configured (missing token).");
  }
  return `Bearer ${token}`;
}

function parseProblem(rawBody) {
  try {
    const parsed = rawBody ? JSON.parse(rawBody) : null;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** The human part of a Mailchimp problem document, so the agent can relay the reason. */
function providerMessage(method, status, problem, rawBody) {
  if (status === 401) {
    return "Mailchimp rejected the connection. The plugin needs to be reconnected in Hay.";
  }
  if (status >= 500 && method !== "GET") {
    return (
      `Mailchimp failed (HTTP ${status}) and did not confirm whether this change went through. ` +
      "Check the contact with mailchimp_get_subscriber before trying again."
    );
  }
  if (status === 429) return "Mailchimp is rate limiting requests. Wait a minute and try again.";
  const parts = [];
  if (problem) {
    if (typeof problem.detail === "string" && problem.detail) parts.push(problem.detail);
    if (Array.isArray(problem.errors)) {
      for (const e of problem.errors) {
        if (e && typeof e.message === "string") {
          parts.push(e.field ? `${e.field}: ${e.message}` : e.message);
        }
      }
    }
  }
  if (status === 403) {
    return (
      "Mailchimp did not allow this" +
      (parts.length ? ` (${parts.join(" — ")})` : "") +
      ". The connected Mailchimp user may not have the role this needs (Manager or Admin)."
    );
  }
  if (parts.length) return `Mailchimp refused: ${parts.join(" — ")}`;
  if (!rawBody) return `Mailchimp answered HTTP ${status} with no details.`;
  return `Mailchimp answered HTTP ${status}: ${String(rawBody).slice(0, 300)}`;
}

class MailchimpApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    const problem = parseProblem(rawBody);
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      providerMessage(method, status, problem, rawBody),
      { details: { method, path, status, ...(problem?.title ? { title: problem.title } : {}) } },
    );
    this.name = "MailchimpApiError";
    this.status = status;
    this.title = typeof problem?.title === "string" ? problem.title : "";
  }
}

/**
 * Call the Mailchimp Marketing API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path - "/lists/abc/members/<hash>"
 * @param {{ query?: object, body?: object }} [options]
 */
async function mcApi(method, path, { query, body } = {}) {
  const url = new URL(`${baseUrl()}${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
    }
  }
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
          ? "Mailchimp did not respond. Try again in a moment."
          : "Mailchimp did not confirm whether this change went through. Check the contact with " +
              "mailchimp_get_subscriber before trying again.",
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
    if (!response.ok) throw new MailchimpApiError(method, path, response.status, text);
    return text ? JSON.parse(text) : null;
  }
}

module.exports = { mcApi, MailchimpApiError, DC_PATTERN };
