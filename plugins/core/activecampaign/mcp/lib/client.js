/**
 * ActiveCampaign API v3 client (native `fetch`, no axios).
 *
 * Docs: https://developers.activecampaign.com/reference/authentication
 *   base  https://<account>.api-us1.com/api/3   header  Api-Token: <key>
 * Rate limit: 5 requests/second per account; a 429 carries Retry-After (seconds).
 *   https://developers.activecampaign.com/reference/rate-limits
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   ACTIVECAMPAIGN_API_URL  account API origin, e.g. https://acme.api-us1.com
 *   ACTIVECAMPAIGN_API_KEY  the API user's key (Settings → Developer)
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors.
 *
 * Replay policy: a 429 was never processed, so any method may retry. A transport
 * error, timeout or 5xx may have been applied server-side (a re-POSTed deal
 * would be created twice), so only idempotent GETs are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
/** Longest Retry-After we wait out inside one tool call; beyond it we report RATE_LIMITED. */
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function baseUrl() {
  const url = (process.env.ACTIVECAMPAIGN_API_URL || "").trim().replace(/\/+$/, "");
  if (!url) {
    throw toolError(
      "INTERNAL",
      "The ActiveCampaign connection is not configured (missing API URL).",
    );
  }
  return `${url}/api/3`;
}

function apiKey() {
  const key = (process.env.ACTIVECAMPAIGN_API_KEY || "").trim();
  if (!key) {
    throw toolError(
      "INTERNAL",
      "The ActiveCampaign connection is not configured (missing API key).",
    );
  }
  return key;
}

class ActiveCampaignApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      providerMessage(status, rawBody),
      {
        details: { method, path, status },
      },
    );
    this.name = "ActiveCampaignApiError";
    this.status = status;
    this.rawBody = rawBody;
  }
}

/** The human part of an ActiveCampaign error body, so the agent can relay the actual reason. */
function providerMessage(status, rawBody) {
  if (status === 401) {
    return "ActiveCampaign rejected the API key. The plugin needs to be reconnected in Hay.";
  }
  if (status === 403) {
    return (
      "The ActiveCampaign API user is not allowed to do this. An ActiveCampaign admin must grant " +
      "that user the permission (contacts, lists, tags or deals)."
    );
  }
  if (status === 429) {
    return "ActiveCampaign is rate limiting requests (5 per second). Try again in a moment.";
  }
  if (!rawBody) return `ActiveCampaign answered HTTP ${status} with no details.`;
  try {
    const parsed = JSON.parse(rawBody);
    const parts = [];
    if (Array.isArray(parsed?.errors)) {
      for (const e of parsed.errors) {
        if (typeof e?.title === "string" && e.title) parts.push(e.title);
        if (typeof e?.detail === "string" && e.detail) parts.push(e.detail);
      }
    }
    for (const p of [parsed?.message, parsed?.error]) {
      if (typeof p === "string" && p) parts.push(p);
    }
    const unique = parts.filter((p, i) => parts.indexOf(p) === i);
    if (unique.length) return `ActiveCampaign refused: ${unique.join(" — ")}`;
    return `ActiveCampaign answered HTTP ${status}: ${JSON.stringify(parsed).slice(0, 300)}`;
  } catch {
    return `ActiveCampaign answered HTTP ${status}: ${rawBody.slice(0, 300)}`;
  }
}

/**
 * Low-level request: returns `{ status, data }` (data is null for an empty body).
 *
 * @param {string} method
 * @param {string} path - Path under /api/3 beginning with "/", e.g. "/contacts".
 * @param {{ query?: object, body?: object }} [options]
 */
async function acRequest(method, path, { query, body } = {}) {
  const url = new URL(baseUrl() + path);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
    }
  }
  const headers = { "Api-Token": apiKey(), Accept: "application/json" };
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
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait = retryAfter > 0 ? retryAfter * 1000 : Math.pow(2, attempt + 1) * 400;
      if (wait <= MAX_RETRY_AFTER_MS) {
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
    if (!response.ok) throw new ActiveCampaignApiError(method, path, response.status, text);
    return { status: response.status, data: text ? JSON.parse(text) : null };
  }
}

function networkFailure(method, path, err) {
  const idempotent = method === "GET";
  return toolError(
    codeForNetworkFailure({ idempotent }),
    idempotent
      ? "ActiveCampaign did not respond. Try again in a moment."
      : "ActiveCampaign did not confirm whether this change went through. Check the contact " +
          "with activecampaign_get_contact before trying again.",
    { details: { method, path, cause: err?.message || String(err) } },
  );
}

/** Call the API and return the parsed JSON body. */
async function acApi(method, path, options) {
  return (await acRequest(method, path, options)).data;
}

/**
 * Read every page of a list endpoint (offset paging, 100 per page, up to
 * `maxPages`). `sideloads` names extra top-level arrays to collect too (e.g.
 * `dealStages` next to `dealGroups`). Returns `{ items, sideloaded, truncated }`.
 */
async function acListAll(path, key, query = {}, { maxPages = 5, sideloads = [] } = {}) {
  const items = [];
  const sideloaded = Object.fromEntries(sideloads.map((name) => [name, []]));
  for (let page = 0; page < maxPages; page += 1) {
    const res = await acApi("GET", path, { query: { ...query, limit: 100, offset: page * 100 } });
    const batch = Array.isArray(res?.[key]) ? res[key] : [];
    items.push(...batch);
    for (const name of sideloads) {
      if (Array.isArray(res?.[name])) sideloaded[name].push(...res[name]);
    }
    const total = Number(res?.meta?.total);
    if (batch.length < 100 || (Number.isFinite(total) && items.length >= total)) {
      return { items, sideloaded, truncated: false };
    }
  }
  return { items, sideloaded, truncated: true };
}

module.exports = { acApi, acRequest, acListAll, ActiveCampaignApiError, networkFailure };
