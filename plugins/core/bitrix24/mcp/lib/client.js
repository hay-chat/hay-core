/**
 * Bitrix24 REST client (native `fetch`) over an inbound webhook.
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without it):
 *   BITRIX24_WEBHOOK_URL  https://<portal>/rest/<userId>/<code>  (normalised by src/webhook.ts)
 *
 * Every call is `POST <webhook>/<method>` with a JSON body, the classic REST
 * format that works on cloud and self-hosted portals
 * (https://apidocs.bitrix24.com/local-integrations/local-webhooks.html).
 *
 * The webhook URL is a secret. It never appears in an error, log or result:
 * every message built here goes through `redact()`.
 *
 * Limits (https://apidocs.bitrix24.com/limits.html): a leaky bucket per portal
 * (50 requests, draining 2/s on standard plans). Over it, Bitrix24 answers 503
 * QUERY_LIMIT_EXCEEDED without running the method, so that is retried for any
 * method. OPERATION_TIME_LIMIT (429) blocks the method for 5 minutes, so it is
 * not retried here. Other 5xx and network errors are retried for reads only.
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");

const MAX_RETRIES = 3;
const TIMEOUT_MS = 30000;
let backoffMs = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Methods that only read. Anything else is a write and is never replayed after a 5xx/timeout. */
const READ_METHOD = /(\.get|\.list|\.findbycomm|\.fields)$/;

function webhookBase() {
  const base = (process.env.BITRIX24_WEBHOOK_URL || "").replace(/\/+$/, "");
  if (!base) {
    throw toolError("INTERNAL", "The Bitrix24 connection is not configured. Reconnect it in Hay.");
  }
  return base;
}

/** Remove the webhook URL and its secret code from any text. */
function redact(text) {
  const base = (process.env.BITRIX24_WEBHOOK_URL || "").replace(/\/+$/, "");
  let out = String(text ?? "");
  if (!base) return out;
  const code = base.split("/").pop();
  out = out.split(base).join("[redacted]");
  if (code && code.length >= 4) out = out.split(code).join("[redacted]");
  return out;
}

const AUTH_MESSAGE =
  "Bitrix24 rejected the connection (the inbound webhook was deleted, expired or changed). " +
  "Tell the customer the team will follow up, and ask an admin to reconnect Bitrix24 in Hay.";
const SCOPE_MESSAGE =
  "The Bitrix24 webhook is missing the CRM permission, or its employee cannot do this. " +
  "Hand off to the team; an admin needs to give the webhook CRM access.";

/**
 * Turn a Bitrix24 error body into a ToolError. Bitrix24 bodies are
 * `{ error, error_description }`; the description is developer-facing, so only
 * a trimmed, redacted copy is passed on.
 */
function errorFor(method, status, body, { write }) {
  const code = String(body?.error || "").toUpperCase();
  const description = redact(String(body?.error_description || "")).slice(0, 300);
  const details = { method, status, bitrixError: code || undefined };

  if (code === "QUERY_LIMIT_EXCEEDED" || code === "OPERATION_TIME_LIMIT" || status === 429) {
    return toolError(
      "RATE_LIMITED",
      "Bitrix24 is throttling requests right now. Wait a few minutes before trying again.",
      { details },
    );
  }
  if (code === "INSUFFICIENT_SCOPE" || code === "ERROR_METHOD_NOT_FOUND") {
    return toolError("SCOPE_MISSING", SCOPE_MESSAGE, { details });
  }
  if (
    status === 401 ||
    code === "NO_AUTH_FOUND" ||
    code === "INVALID_CREDENTIALS" ||
    code === "EXPIRED_TOKEN"
  ) {
    return toolError("AUTH_FAILED", AUTH_MESSAGE, { details });
  }
  if (code === "ACCESS_DENIED" || /access denied/i.test(description) || status === 403) {
    return toolError("SCOPE_MISSING", SCOPE_MESSAGE, { details });
  }
  if (
    code === "NOT_FOUND" ||
    code === "OWNER_NOT_FOUND" ||
    /not found/i.test(description) ||
    status === 404
  ) {
    return toolError("NOT_FOUND", "That Bitrix24 record does not exist (or was deleted).", {
      details,
    });
  }
  if (status >= 500) {
    return write
      ? toolError(
          "OUTCOME_UNKNOWN",
          `Bitrix24 failed while saving (${method}). It may have been saved anyway: check the ` +
            "record before trying again.",
          { details },
        )
      : toolError("PROVIDER_DOWN", "Bitrix24 is not responding properly. Try again shortly.", {
          details,
        });
  }
  return toolError(
    "PROVIDER_REFUSED",
    `Bitrix24 refused the request${description ? `: ${description}` : ""}.`,
    { details },
  );
}

/**
 * Call a Bitrix24 REST method. Returns the whole parsed body
 * (`{ result, total?, next?, time }`) so list callers can read `total`/`next`.
 *
 * @param {string} method  e.g. "crm.contact.get"
 * @param {object} [params] JSON body
 */
async function bitrix(method, params = {}) {
  const base = webhookBase();
  const write = !READ_METHOD.test(method);
  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(`${base}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (!write && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(backoffMs * 2 ** attempt);
        continue;
      }
      const reason = redact(err?.message || String(err));
      throw write
        ? toolError(
            "OUTCOME_UNKNOWN",
            `Lost the connection to Bitrix24 while saving (${method}). It may have been saved: ` +
              "check the record before trying again.",
            { details: { method, reason } },
          )
        : toolError("PROVIDER_DOWN", "Could not reach Bitrix24. Try again shortly.", {
            details: { method, reason },
          });
    }

    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const limitHit = String(body?.error || "").toUpperCase() === "QUERY_LIMIT_EXCEEDED";
    // QUERY_LIMIT_EXCEEDED never ran the method: safe to retry any call.
    // Other 5xx may have run it: retry reads only.
    const retryable = limitHit || (response.status >= 500 && !write);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(backoffMs * 2 ** attempt);
      continue;
    }
    if (!response.ok || body?.error) {
      throw errorFor(method, response.status, body, { write });
    }
    if (!body || !("result" in body)) {
      throw write
        ? toolError(
            "OUTCOME_UNKNOWN",
            `Bitrix24 sent an unreadable answer while saving (${method}). Check the record before retrying.`,
            { details: { method, status: response.status } },
          )
        : toolError("PROVIDER_DOWN", "Bitrix24 sent an unreadable answer. Try again shortly.", {
            details: { method, status: response.status },
          });
    }
    return body;
  }
}

/** Tests only: shorten the retry back-off. */
function setBackoffForTests(ms) {
  backoffMs = ms;
}

module.exports = { bitrix, redact, errorFor, setBackoffForTests };
