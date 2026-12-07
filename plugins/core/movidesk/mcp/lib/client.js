/**
 * Movidesk public API v1 client (native `fetch`, no axios).
 *
 * Docs: https://atendimento.movidesk.com/kb/article/256/movidesk-ticket-api
 *       https://atendimento.movidesk.com/kb/en/article/189/movidesk-api-people
 *   - Base URL https://api.movidesk.com/public/v1, one account-wide key sent
 *     as the `token` query parameter (Configurações → Conta → Parâmetros →
 *     Ambiente → "Gerar nova chave").
 *   - 10 requests per minute per account. After 3 failed requests the API
 *     answers 429 and blocks the account for 60 s (then 120 s, 300 s); the
 *     wait is in the `retry-after` header.
 *   - The docs define no error body; whatever text comes back is shown,
 *     shortened, with the key removed.
 *
 * The key rides in the URL, so it must never reach a log line, an error
 * message or tool output: every string built from a request goes through
 * `redact`, and error details carry the path without its query string.
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   MOVIDESK_TOKEN     the account's API key
 *
 * Replay policy: a 429 was not processed, so any method may wait and retry
 * once when the wait is short. A network error, timeout or 5xx may have been
 * applied (a re-sent PATCH would post the reply twice), so only GETs are
 * replayed, once: failed requests count towards Movidesk's lock-out.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://api.movidesk.com/public/v1";
const MAX_RETRIES = 1;
const DEFAULT_TIMEOUT_MS = 30000;
/** The longest `retry-after` worth waiting inside a tool call. */
const MAX_WAIT_MS = 5000;
/** Backoff base between retries; tests set it to 0. */
const timing = { backoffMs: 500 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function apiToken() {
  const token = (process.env.MOVIDESK_TOKEN || "").trim();
  if (!token) {
    throw toolError("INTERNAL", "The Movidesk connection is not configured (missing API key).");
  }
  return token;
}

/** Remove the API key (and any `token=` query value) from text before it is shown or logged. */
function redact(text) {
  let out = String(text ?? "");
  const token = (process.env.MOVIDESK_TOKEN || "").trim();
  if (token) out = out.split(token).join("[redacted]");
  return out.replace(/token=[^&\s"']*/gi, "token=[redacted]");
}

class MovideskApiError extends ToolError {
  constructor(method, path, status, rawBody, retryAfter) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      providerMessage(method, status, rawBody, retryAfter),
      { details: { method, path, status } },
    );
    this.name = "MovideskApiError";
    this.status = status;
  }
}

/** A message the agent can act on, with the human part of Movidesk's answer when there is one. */
function providerMessage(method, status, rawBody, retryAfter) {
  if (status === 401 || status === 403) {
    return (
      "Movidesk rejected the API key (it may have been regenerated). The plugin needs to be " +
      "reconnected in Hay.chat. Hand off to the team."
    );
  }
  if (status === 429) {
    const wait = retryAfter > 0 ? `${Math.ceil(retryAfter)} seconds` : "a minute";
    return (
      `Movidesk is rate limiting this account (10 requests per minute). Wait ${wait} and try ` +
      "again, or hand off to the team."
    );
  }
  if (status >= 500 && method !== "GET") {
    return (
      `Movidesk answered HTTP ${status}, so this change may or may not have been saved. Check ` +
      "the ticket with movidesk_get_ticket before trying again."
    );
  }
  const detail = bodyText(rawBody);
  return detail
    ? `Movidesk refused (HTTP ${status}): ${detail}`
    : `Movidesk answered HTTP ${status} with no details.`;
}

/** The readable part of an error body: a JSON message field, or the text itself. */
function bodyText(rawBody) {
  const raw = String(rawBody ?? "").trim();
  if (!raw) return "";
  let text = raw;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "string") text = parsed;
    else if (parsed && typeof parsed === "object") {
      const parts = [parsed.message, parsed.Message, parsed.error, parsed.title].filter(
        (part) => typeof part === "string" && part,
      );
      if (parts.length) text = parts.join(" — ");
    }
  } catch {
    // not JSON: keep the text
  }
  return redact(text).slice(0, 300);
}

/**
 * Call the Movidesk API and return the parsed JSON body (null when empty).
 *
 * @param {string} method
 * @param {string} path - Path below /public/v1, beginning with "/", e.g. "/tickets".
 * @param {{ query?: object, body?: unknown }} [options]
 */
async function mdApi(method, path, { query, body } = {}) {
  const url = new URL(`${BASE_URL}${path}`);
  url.searchParams.set("token", apiToken());
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }

  const headers = { Accept: "application/json" };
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
      const idempotent = method === "GET";
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * timing.backoffMs);
        continue;
      }
      // Only the error's class name: a fetch error's message or cause can quote the URL.
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Movidesk did not respond. Try again in a moment."
          : "Movidesk did not confirm whether this change went through. Check the ticket with " +
              "movidesk_get_ticket before trying again.",
        { details: { method, path, cause: err?.name || "Error" } },
      );
    }

    const retryAfter = Number(response.headers.get("retry-after"));
    if (attempt < MAX_RETRIES) {
      if (response.status === 429 && retryAfter > 0 && retryAfter * 1000 <= MAX_WAIT_MS) {
        attempt += 1;
        await sleep(retryAfter * 1000);
        continue;
      }
      if (response.status >= 500 && method === "GET") {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * timing.backoffMs);
        continue;
      }
    }

    const text = await response.text();
    if (!response.ok) {
      throw new MovideskApiError(method, path, response.status, text, retryAfter);
    }
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      // A 2xx that is not JSON (e.g. a bare id): the caller reads what it needs from the text.
      return text.trim();
    }
  }
}

module.exports = { mdApi, redact, MovideskApiError, timing, BASE_URL };
