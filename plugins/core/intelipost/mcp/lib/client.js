/**
 * Intelipost REST client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   INTELIPOST_API_KEY  the merchant's Intelipost API key
 *
 * Verified against the TMS Embarcador docs (https://docs.intelipost.com.br,
 * project "tms-embarcador", OpenAPI at reference/openapi.json):
 *  - base https://api.intelipost.com.br/api/v1, key in an `api-key` header
 *    (docs/introducao/api-endpoint-e-autenticacao.md)
 *  - headers platform / platform-version / plugin / plugin-version identify the
 *    connector (docs/introducao/api-headers.md); neutral values are sent, nothing
 *    that names the merchant or Hay.chat.
 *  - every answer is `{ status: "OK" | "ERROR", messages: [{ type, text, key }], content }`
 *  - 429 with `ratelimit-reset` (seconds) when rate limited (docs/introducao/Rate-Limit.md)
 *  - 401 bad or missing key, 403 key not allowed, 404 wrong URL, 500 internal
 *    (responses trait:response40X / trait:response50X)
 *
 * TODO(verify): how an unknown order number or tracking code is answered is not
 * documented (404, a 400 with a "not found" message, or a 200 with empty
 * content); all three read as "not found" for lookups.
 *
 * None of these calls change anything at Intelipost (a quote is a POST that only
 * stores the quote), so a network error, a 429 or a 5xx is retried once.
 */

const { toolError, codeForHttpStatus } = require("@hay/plugin-sdk/tool-errors");

const API_BASE = "https://api.intelipost.com.br/api/v1";
const TIMEOUT_MS = 20000;
const RETRY_DELAY_MS = 400;
const MAX_RETRY_WAIT_MS = 5000;

// Connector identification Intelipost asks for. Deliberately generic.
const CONNECTOR_HEADERS = Object.freeze({
  platform: "support-agent",
  "platform-version": "1.0",
  plugin: "support-agent",
  "plugin-version": "1.0.0",
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function apiKey() {
  const value = (process.env.INTELIPOST_API_KEY || "").trim();
  if (!value) {
    throw toolError("INTERNAL", "The Intelipost connection is not configured (missing API key).");
  }
  return value;
}

/** The human text of an Intelipost answer's `messages`, or "". */
function providerMessage(data) {
  if (typeof data === "string") return data.slice(0, 300);
  if (!data || typeof data !== "object") return "";
  const texts = (Array.isArray(data.messages) ? data.messages : [])
    .map((m) => (m && typeof m.text === "string" ? m.text.trim() : ""))
    .filter(Boolean);
  if (typeof data.message === "string" && data.message.trim()) texts.push(data.message.trim());
  return [...new Set(texts)].join(" ").slice(0, 300);
}

const NOT_FOUND_TEXT = /(not[._ -]?found|nao[._ -]?encontrad|não[._ -]?encontrad|inexistente)/i;

/** True when an error body says the thing looked up does not exist. */
function saysNotFound(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.messages)) return false;
  return data.messages.some(
    (m) =>
      m && (NOT_FOUND_TEXT.test(String(m.key || "")) || NOT_FOUND_TEXT.test(String(m.text || ""))),
  );
}

const RECONNECT =
  "The store team has to update the Intelipost API key in the plugin settings; until then " +
  "Intelipost is unavailable here.";

function httpError(status, data, path) {
  const said = providerMessage(data);
  const details = { path, status, ...(said ? { intelipostMessage: said } : {}) };
  if (status === 401) {
    return toolError("AUTH_FAILED", `Intelipost rejected the API key. ${RECONNECT}`, { details });
  }
  if (status === 403) {
    return toolError(
      "SCOPE_MISSING",
      `The Intelipost API key is not allowed to do this${said ? ` (${said})` : ""}. ${RECONNECT}`,
      { details },
    );
  }
  if (status === 429) {
    return toolError("RATE_LIMITED", "Intelipost is limiting requests. Try again in a moment.", {
      details,
    });
  }
  if (status >= 500) {
    return toolError(
      "PROVIDER_DOWN",
      "Intelipost is unavailable right now. Try again in a moment.",
      { details },
    );
  }
  return toolError(
    codeForHttpStatus(status, { idempotent: true }),
    `Intelipost refused the request${said ? `: ${said}` : ` (HTTP ${status})`}.`,
    { details },
  );
}

function retryWait(response) {
  const seconds =
    Number(response.headers.get("retry-after")) || Number(response.headers.get("ratelimit-reset"));
  return seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_WAIT_MS) : RETRY_DELAY_MS;
}

/**
 * Call Intelipost and return the `content` of an OK answer.
 * HTTP and `status: "ERROR"` answers become ToolErrors. With `allowNotFound`, a
 * 404 or an error that says "not found" is returned as `null`.
 *
 * @param {"GET"|"POST"} method
 * @param {string} path - beginning with "/", relative to /api/v1
 * @param {{ body?: object, allowNotFound?: boolean }} [options]
 */
async function intelipost(method, path, { body, allowNotFound = false } = {}) {
  const headers = {
    "api-key": apiKey(),
    Accept: "application/json",
    "Content-Type": "application/json",
    ...CONNECTOR_HEADERS,
  };
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(API_BASE + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (attempt === 0) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw toolError("PROVIDER_DOWN", "Intelipost did not respond. Try again in a moment.", {
        details: { path, cause: err?.message || String(err) },
      });
    }
    if ((response.status === 429 || response.status >= 500) && attempt === 0) {
      await sleep(retryWait(response));
      continue;
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (allowNotFound && (response.status === 404 || (!response.ok && saysNotFound(data)))) {
      return null;
    }
    if (!response.ok) throw httpError(response.status, data, path);
    if (data === null || typeof data !== "object") {
      throw toolError(
        "PROVIDER_DOWN",
        "Intelipost returned a response that is not JSON. Try again.",
        { details: { path, status: response.status } },
      );
    }
    if (String(data.status || "").toUpperCase() === "ERROR") {
      if (allowNotFound && saysNotFound(data)) return null;
      throw httpError(400, data, path);
    }
    return data.content ?? null;
  }
}

module.exports = { intelipost, providerMessage, saysNotFound, API_BASE, CONNECTOR_HEADERS };
