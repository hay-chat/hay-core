/**
 * Gorgias REST client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   GORGIAS_SUBDOMAIN      "acme" for https://acme.gorgias.com
 *   GORGIAS_AUTHORIZATION  full Authorization header: "Basic …" (email:API key) or "Bearer …" (OAuth)
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; GorgiasApiError
 * also keeps the HTTP `status`.
 *
 * Rate limits (leaky bucket): 40 requests / 20 s for API keys, 80 / 20 s for OAuth
 * apps; a 429 carries Retry-After. A 429 was not processed, so any method is
 * retried on it. Network errors and 5xx are retried for GET only: a write may
 * already have gone through.
 *
 * @see https://developers.gorgias.com/reference/limitations
 * @see https://developers.gorgias.com/reference/errors
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RETRY_AFTER_MS = 10000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function connection() {
  const subdomain = (process.env.GORGIAS_SUBDOMAIN || "").trim();
  const authorization = (process.env.GORGIAS_AUTHORIZATION || "").trim();
  if (!subdomain || !authorization) {
    throw toolError(
      "INTERNAL",
      "The Gorgias connection is not configured (subdomain or credentials).",
    );
  }
  return { subdomain, authorization };
}

/** https://<subdomain>.gorgias.com */
function baseUrl() {
  return `https://${connection().subdomain}.gorgias.com`;
}

class GorgiasApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      providerMessage(method, status, rawBody),
      { details: { method, path, status } },
    );
    this.name = "GorgiasApiError";
    this.status = status;
  }
}

/** The human part of a Gorgias error body (`{ error: { msg, data } }`, `{ error }` or `{ message }`). */
function providerMessage(method, status, rawBody) {
  if (status === 401) {
    return (
      "Gorgias rejected the credentials (the API key was revoked or the connection expired). " +
      "The merchant needs to reconnect Gorgias in the plugin settings."
    );
  }
  if (status === 403) {
    return (
      "The connected Gorgias user is not allowed to do this (their role, or a permission the " +
      "connection was not granted). Hand the conversation to the team instead."
    );
  }
  if (status === 429) return "Gorgias is limiting requests right now. Try again in a few seconds.";
  if (status >= 500 && method !== "GET") {
    return (
      `Gorgias failed (HTTP ${status}) and the change may or may not have been saved. ` +
      "Check the ticket before trying again."
    );
  }
  if (!rawBody) return `Gorgias answered HTTP ${status} with no details.`;
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    // An HTML error page says nothing useful to the agent.
    return `Gorgias answered HTTP ${status}.`;
  }
  const error = parsed && parsed.error;
  const parts = [];
  if (typeof error === "string") parts.push(error);
  if (error && typeof error === "object") {
    if (typeof error.msg === "string") parts.push(error.msg);
    if (error.data && typeof error.data === "object") parts.push(flattenFieldErrors(error.data));
  }
  if (typeof parsed?.message === "string") parts.push(parsed.message);
  const text = parts.filter(Boolean).join(" — ");
  return text
    ? `Gorgias refused: ${text}`
    : `Gorgias answered HTTP ${status}: ${JSON.stringify(parsed).slice(0, 300)}`;
}

/** `{ subject: ["Too long"], messages: { 0: { channel: ["…"] } } }` → "subject: Too long; messages.0.channel: …" */
function flattenFieldErrors(data, prefix = "") {
  const out = [];
  for (const [key, value] of Object.entries(data)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(value))
      out.push(`${name}: ${value.filter((v) => typeof v === "string").join(", ")}`);
    else if (value && typeof value === "object") out.push(flattenFieldErrors(value, name));
    else if (typeof value === "string") out.push(`${name}: ${value}`);
  }
  return out.filter(Boolean).join("; ");
}

/**
 * Call the Gorgias REST API and return the parsed JSON body (null for 204).
 *
 * @param {"GET"|"POST"|"PUT"} method
 * @param {string} path - Path beginning with "/api/".
 * @param {{ query?: Record<string, unknown>, body?: unknown }} [options]
 */
async function gorgias(method, path, { query, body } = {}) {
  const { authorization } = connection();
  const url = new URL(baseUrl() + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  const headers = { Authorization: authorization, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let attempt = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      if (method === "GET" && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent: method === "GET" }),
        method === "GET"
          ? "Gorgias did not respond. Try again in a moment."
          : "Gorgias did not respond, so the change may or may not have been saved. Check the ticket before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (response.status >= 500 && method === "GET");
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait =
        response.status === 429 && retryAfter > 0
          ? Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS)
          : Math.pow(2, attempt) * 400;
      console.error(
        `[gorgias] retry ${attempt}/${MAX_RETRIES} after ${wait}ms (HTTP ${response.status})`,
      );
      await sleep(wait);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new GorgiasApiError(method, path, response.status, text);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw toolError("PROVIDER_DOWN", "Gorgias returned a response that is not JSON.", {
        details: { method, path, status: response.status },
      });
    }
  }
}

module.exports = { gorgias, baseUrl, GorgiasApiError };
