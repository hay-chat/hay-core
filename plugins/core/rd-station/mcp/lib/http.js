/**
 * One HTTP helper for both RD Station APIs (native `fetch`).
 *
 * Retry policy: a 429 is retried for any method (the request was refused, not
 * processed), honouring Retry-After up to 5 s. A 5xx or network failure is
 * retried for GET only: a write that timed out may have been applied, so it
 * becomes OUTCOME_UNKNOWN and the agent is told to check before retrying.
 *
 * Every failure is a ToolError (@hay/plugin-sdk/tool-errors). RdApiError keeps
 * the HTTP status and RD Station's error types. Details carry the path only,
 * never the query string (the CRM token rides there).
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const MAX_RETRIES = 2;
const TIMEOUT_MS = 30000;
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The human messages and error types in an RD Station error body. Marketing
 * answers `{ errors: { error_type, error_message } }`, `{ errors: [ ... ] }` or
 * `{ errors: { field: [ { error_type, error_message } ] } }`; CRM v1 answers
 * `{ errors: { field: ["message"] } }` or `{ error: "message" }`.
 */
function parseErrorBody(rawBody) {
  const messages = [];
  const types = [];
  let parsed;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    return { messages, types };
  }
  const walk = (node, field) => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") {
      messages.push(field && !/^(base|error|message)$/.test(field) ? `${field}: ${node}` : node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, field));
      return;
    }
    if (typeof node !== "object") return;
    if (typeof node.error_type === "string") types.push(node.error_type);
    if (typeof node.error_message === "string") {
      const where = typeof node.path === "string" ? node.path.replace(/^\$\./, "") : field;
      walk(node.error_message, where);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "error_type" || key === "validation_rules") continue;
      walk(value, key === "errors" || key === "error" || key === "message" ? field : key);
    }
  };
  walk(parsed, null);
  return {
    messages: messages.filter((m, i) => m && messages.indexOf(m) === i).slice(0, 5),
    types,
  };
}

class RdApiError extends ToolError {
  constructor({ product, path, status, rawBody, idempotent, describe }) {
    const { messages, types } = parseErrorBody(rawBody);
    const special =
      describe(status, types) ||
      (status >= 500 && !idempotent
        ? `${product} failed (HTTP ${status}) and the change may still have been saved. Check ` +
          "the record before trying again."
        : null);
    const message =
      special ||
      (messages.length
        ? `${product} refused: ${messages.join(" — ")}`
        : `${product} answered HTTP ${status}.`);
    super(codeForHttpStatus(status, { idempotent }), message, { details: { path, status } });
    this.name = "RdApiError";
    this.status = status;
    this.errorTypes = types;
  }
}

/**
 * Send one request and return the parsed JSON body (null when empty).
 *
 * @param {object} options
 * @param {string} options.product   "RD Station Marketing" | "RD Station CRM", for messages
 * @param {URL} options.url
 * @param {string} options.path      Path for error details (no query string)
 * @param {string} options.method
 * @param {Record<string, string>} options.headers
 * @param {unknown} [options.body]
 * @param {(status: number, types: string[]) => string | null} options.describe
 *        Product-specific message for a status (auth, scope, rate limit), or null.
 */
async function send({ product, url, path, method, headers, body, describe }) {
  const idempotent = method === "GET";
  const init = {
    method,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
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
          ? `${product} did not respond. Try again in a moment.`
          : `${product} did not answer, so it is unknown whether the change was saved. Check ` +
              "the record before trying again.",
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
      throw new RdApiError({ product, path, status: response.status, rawBody: text, idempotent, describe });
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw toolError(
        idempotent ? "PROVIDER_DOWN" : "OUTCOME_UNKNOWN",
        `${product} returned a response that is not JSON.`,
        { details: { path, status: response.status } },
      );
    }
  }
}

module.exports = { send, RdApiError, parseErrorBody };
