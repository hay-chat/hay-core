/**
 * Mews Connector API client (native `fetch`, no axios).
 *
 * Docs: https://docs.mews.com/connector-api (moved from mews-systems.gitbook.io/connector-api).
 *  - Requests:     https://docs.mews.com/connector-api/guidelines/requests
 *  - Responses:    https://docs.mews.com/connector-api/guidelines/responses
 *  - Environments: https://docs.mews.com/connector-api/guidelines/environments
 *
 * API facts encoded here so tools don't have to care:
 *  - Every operation is `POST {PlatformAddress}/api/connector/v1/{resource}/{action}` with a JSON
 *    body. Authentication travels IN THE BODY: `ClientToken` (the integration's, issued by Mews
 *    after certification), `AccessToken` (the property's) and `Client` (name + version).
 *  - Platform addresses: production https://api.mews.com, demo https://api.mews-demo.com.
 *  - Errors are `{ Message, RequestId?, Details? }`. 401 = bad/expired tokens or a disabled
 *    integration; 403 = a business rule the property should see; 408 = too heavy, ask for less;
 *    409 = data changed; 429 = 200 requests per AccessToken per 30 s (sliding), with Retry-After.
 *
 * Because the tokens are in the body, the body is NEVER logged, never put in an error and never
 * echoed. Error messages from Mews are scrubbed of both tokens before they reach the agent.
 *
 * Replay policy: 429 was never processed, so any operation may retry. A transport error,
 * timeout, 408 or 5xx may have been applied server-side, so only read operations are replayed;
 * a write answers OUTCOME_UNKNOWN instead.
 *
 * Env (injected by the plugin worker, read at call time so tests can require this module):
 *   MEWS_CLIENT_TOKEN   the integration's ClientToken
 *   MEWS_ACCESS_TOKEN   the property's AccessToken
 *   MEWS_CLIENT_NAME    the Client value ("<name> <version>")
 *   MEWS_API_BASE       platform address (defaults to production)
 */

const { ToolError, toolError, codeForNetworkFailure } = require("@hay/plugin-sdk/tool-errors");

const PRODUCTION_BASE = "https://api.mews.com";
const DEMO_BASE = "https://api.mews-demo.com";
const ALLOWED_BASES = new Set([PRODUCTION_BASE, DEMO_BASE]);
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RATE_LIMIT_WAIT_MS = 10000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function settings() {
  const clientToken = (process.env.MEWS_CLIENT_TOKEN || "").trim();
  const accessToken = (process.env.MEWS_ACCESS_TOKEN || "").trim();
  const clientName = (process.env.MEWS_CLIENT_NAME || "").trim();
  const base = (process.env.MEWS_API_BASE || PRODUCTION_BASE).trim().replace(/\/+$/, "");
  if (!clientToken || !accessToken || !clientName) {
    throw toolError(
      "INTERNAL",
      "The Mews connection is not configured (missing ClientToken, AccessToken or client name).",
    );
  }
  if (!ALLOWED_BASES.has(base)) {
    throw toolError("INTERNAL", "The Mews platform address is not a Mews API host.");
  }
  return { clientToken, accessToken, clientName, base };
}

/** Replace any occurrence of a secret with a placeholder (Mews messages can quote input). */
function redact(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join("[redacted]");
  }
  return out;
}

class MewsApiError extends ToolError {
  constructor(operation, status, code, message, requestId) {
    super(code, message, { details: { operation, status, ...(requestId ? { requestId } : {}) } });
    this.name = "MewsApiError";
    this.status = status;
  }
}

/** Status → shared error code, following the Mews meaning of each status. */
function codeFor(status, write) {
  if (status === 400) return "BAD_INPUT";
  if (status === 401) return "AUTH_FAILED";
  if (status === 403) return "PROVIDER_REFUSED";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "PRECONDITION";
  if (status === 429) return "RATE_LIMITED";
  if (status === 408 || status >= 500) return write ? "OUTCOME_UNKNOWN" : "PROVIDER_DOWN";
  return "PROVIDER_REFUSED";
}

function describe(status, providerMessage, write) {
  if (status === 401) {
    return (
      "Mews refused the connection: the property's access token is wrong or was revoked, or " +
      "the integration was disabled in Mews. Ask the hotel to reconnect the plugin."
    );
  }
  if (status === 429) return "Mews is limiting requests right now. Try again in a minute.";
  if (status === 408 || status >= 500) {
    return write
      ? "Mews did not confirm whether this change went through. Check in Mews before trying again."
      : "Mews did not answer in time. Try again in a moment.";
  }
  const message = providerMessage ? providerMessage.slice(0, 400) : `HTTP ${status}`;
  if (status === 403) return `Mews refused the action: ${message}`;
  return `Mews answered: ${message}`;
}

/** Pull `Message` and `RequestId` out of an error body without ever echoing the raw body. */
function parseError(rawBody) {
  try {
    const parsed = JSON.parse(rawBody);
    return {
      message: typeof parsed?.Message === "string" ? parsed.Message : null,
      requestId: typeof parsed?.RequestId === "string" ? parsed.RequestId : null,
    };
  } catch {
    return { message: null, requestId: null };
  }
}

/**
 * Call one Connector API operation and return the parsed JSON body (null when empty).
 *
 * @param {string} operation - "resource/action", e.g. "reservations/getAll/2023-06-06".
 * @param {object} [params]  - Operation parameters; the auth fields are added here.
 * @param {{ write?: boolean }} [options] - `write: true` for operations that change data.
 */
async function mews(operation, params = {}, { write = false } = {}) {
  const { clientToken, accessToken, clientName, base } = settings();
  const secrets = [clientToken, accessToken];
  const url = `${base}/api/connector/v1/${operation}`;
  const body = JSON.stringify({
    ClientToken: clientToken,
    AccessToken: accessToken,
    Client: clientName,
    ...params,
  });

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      if (!write && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      // The cause is a transport message (never the body); scrub it all the same.
      const cause = redact(err?.message || String(err), secrets).slice(0, 200);
      throw toolError(
        codeForNetworkFailure({ idempotent: !write }),
        write
          ? "Mews did not confirm whether this change went through. Check in Mews before trying again."
          : "Mews did not respond. Try again in a moment.",
        { details: { operation, cause } },
      );
    }

    const retryable =
      response.status === 429 ||
      (!write && (response.status >= 500 || response.status === 408));
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait =
        response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, MAX_RATE_LIMIT_WAIT_MS)
          : Math.pow(2, attempt) * 500;
      console.error(`[mews] ${operation}: retry ${attempt}/${MAX_RETRIES} after HTTP ${response.status}`);
      await sleep(wait);
      continue;
    }

    const text = await response.text();
    if (!response.ok) {
      const { message, requestId } = parseError(text);
      const safeMessage = message ? redact(message, secrets) : null;
      console.error(
        `[mews] ${operation} failed: HTTP ${response.status}${requestId ? ` (request ${requestId})` : ""}`,
      );
      throw new MewsApiError(
        operation,
        response.status,
        codeFor(response.status, write),
        describe(response.status, safeMessage, write),
        requestId,
      );
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw toolError("PROVIDER_DOWN", "Mews returned a response that could not be read.", {
        details: { operation },
      });
    }
  }
}

/**
 * Read every page of a paginated `getAll` (cursor pagination), up to `max` items.
 * `key` is the array in the response ("Customers", "Reservations"...).
 */
async function mewsAll(operation, params, key, { max = 1000, pageSize = 100 } = {}) {
  const items = [];
  let cursor = null;
  while (items.length < max) {
    const count = Math.min(pageSize, max - items.length);
    const data = await mews(operation, {
      ...params,
      Limitation: cursor ? { Count: count, Cursor: cursor } : { Count: count },
    });
    const page = Array.isArray(data?.[key]) ? data[key] : [];
    items.push(...page);
    cursor = data?.Cursor ?? null;
    if (!cursor || page.length < count) break;
  }
  return items;
}

module.exports = { mews, mewsAll, redact, MewsApiError, PRODUCTION_BASE, DEMO_BASE };
