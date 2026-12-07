/**
 * Bagy REST client (native `fetch`, no axios).
 *
 * Docs: https://developers.bagy.com.br/ (single page; anchors #autorizacao,
 * #apis-de-pedidos, #api-de-clientes, #api-de-produtos).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   BAGY_API_ADDRESS   the store's own API root, e.g. https://minhaloja.commercesuite.com.br/web_api
 *   BAGY_ACCESS_TOKEN  access token (lives a few hours)
 *
 * API quirks encoded here so tools don't have to care:
 *  - Every store has its own host; there is no shared API host.
 *  - The access token travels as the `access_token` query parameter.
 *  - It expires after a few hours. Only the worker renews it, because only the
 *    worker can save the new tokens (Bagy may rotate the refresh token); the
 *    SDK restarts this process with the new token.
 *  - The only write here (PUT /orders/cancel/{id}, #cancelar-pedido-put) has no body.
 *  - Lists wrap each row: `{ paging, Orders: [{ Order: {…} }] }`. An empty
 *    result can come back as 404 "No records found", so `bagyList` reads a
 *    list 404 as an empty page.
 *  - Limits: 180 requests/minute and 10,000/day per store (50,000 for
 *    corporate stores).
 *
 * Replay policy: a 429 was never processed, so any method may retry. A
 * transport error, timeout or 5xx may have been applied server-side (a
 * re-sent cancel would run twice), so only GETs are replayed.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function apiAddress() {
  const address = (process.env.BAGY_API_ADDRESS || "").trim().replace(/\/+$/, "");
  if (!address) {
    throw toolError("INTERNAL", "The Bagy connection is not configured (missing API address).");
  }
  return address;
}

function accessToken() {
  const token = (process.env.BAGY_ACCESS_TOKEN || "").trim();
  if (!token) {
    throw toolError("INTERNAL", "The Bagy connection is not configured (missing access token).");
  }
  return token;
}

/**
 * Bagy dates ("2026-12-07 14:58:21") carry no zone; they are Brasília time
 * (UTC-3). Null for empty or "0000-00-00" values.
 */
function parseBagyDate(value) {
  if (typeof value !== "string" || !value.trim() || value.startsWith("0000-00-00")) return null;
  const iso = value.trim().replace(" ", "T");
  const withTime = iso.includes("T") ? iso : `${iso}T00:00:00`;
  const ms = Date.parse(`${withTime}-03:00`);
  return Number.isFinite(ms) ? ms : null;
}

const AUTH_FAILED_MESSAGE =
  "Bagy rejected the store's access key. Hay.chat renews it on its own within a minute or two; " +
  "if this keeps happening the store owner must reconnect Bagy in Hay.chat (paste a new code " +
  "from Meus aplicativos). Hand the conversation to the team meanwhile.";

class BagyApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      `Bagy API ${method} ${path} failed: HTTP ${status}: ${describe(status, rawBody)}`,
      { details: { method, path, status } },
    );
    this.name = "BagyApiError";
    this.status = status;
  }
}

/**
 * Human part of a Bagy error body: `{ code, url, name, causes }` or `{ message }`.
 * The body's `url` echoes the request, access token included, so neither it nor
 * an unparsed body is ever passed on; anything token-shaped is masked too.
 */
function describe(status, rawBody) {
  if (status === 401) return AUTH_FAILED_MESSAGE;
  if (!rawBody) return "(empty response body)";
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return "(the store answered with a page that is not JSON)";
  }
  const causes = Array.isArray(parsed?.causes)
    ? parsed.causes.filter((c) => typeof c === "string").join("; ")
    : typeof parsed?.causes === "string"
      ? parsed.causes
      : "";
  const parts = [parsed?.name, parsed?.message, causes]
    .filter((p) => typeof p === "string" && p)
    .join(" — ");
  if (!parts) return "(no error message)";
  return parts.replace(/access_token=[^&\s"]*/gi, "access_token=***").slice(0, 400);
}

/**
 * Call the store API and return the parsed JSON body.
 *
 * @param {string} method
 * @param {string} path - Path under the API address, e.g. "/orders/12/complete".
 * @param {{ query?: object }} [options]
 */
async function bagyApi(method, path, { query } = {}) {
  let attempt = 0;
  while (true) {
    const url = new URL(`${apiAddress()}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === "") continue;
        url.searchParams.set(key, String(value));
      }
    }
    url.searchParams.set("access_token", accessToken());

    let response;
    try {
      response = await fetch(url, {
        method,
        headers: { Accept: "application/json" },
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
          ? "The Bagy store did not respond. Try again in a moment."
          : "Bagy did not confirm whether this change went through. Check the order before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    const retryable = response.status === 429 || (response.status >= 500 && method === "GET");
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait =
        response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 5000)
          : Math.pow(2, attempt) * 400;
      await sleep(wait);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new BagyApiError(method, path, response.status, text);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw toolError("PROVIDER_REFUSED", `Bagy returned a response that is not JSON for ${path}.`);
    }
  }
}

/**
 * List endpoint: `{ items, total }` with each row unwrapped from its
 * `{ <Entity>: {…} }` envelope. A 404 is an empty page.
 *
 * @param {string} path
 * @param {string} listKey - e.g. "Orders"
 * @param {string} rowKey - e.g. "Order"
 * @param {object} [query]
 */
async function bagyList(path, listKey, rowKey, query) {
  let data;
  try {
    data = await bagyApi("GET", path, { query });
  } catch (err) {
    if (err instanceof BagyApiError && err.status === 404) return { items: [], total: 0 };
    throw err;
  }
  const rows = Array.isArray(data?.[listKey]) ? data[listKey] : [];
  const total = Number(data?.paging?.total);
  return {
    items: rows.map((row) => row?.[rowKey]).filter(Boolean),
    total: Number.isFinite(total) ? total : rows.length,
  };
}

module.exports = { bagyApi, bagyList, BagyApiError, parseBagyDate };
