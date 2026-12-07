/**
 * Tray Commerce REST client (native `fetch`, no axios).
 *
 * Docs: https://developers.tray.com.br/ (single page; anchors #autorizacao,
 * #apis-de-pedidos, #api-de-clientes, #api-de-produtos).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   TRAY_API_ADDRESS        the store's own API root, e.g. https://www.loja.com.br/web_api
 *   TRAY_ACCESS_TOKEN       access token (lives about 3 hours)
 *   TRAY_ACCESS_EXPIRES_AT  ISO time the access token expires
 *   TRAY_REFRESH_TOKEN      refresh token (lives about 30 days)
 *
 * API quirks encoded here so tools don't have to care:
 *  - Every store has its own host; there is no shared API host.
 *  - The access token travels as the `access_token` query parameter.
 *  - It expires after a few hours: GET {api}/auth?refresh_token=… issues a new
 *    one. This process refreshes in memory (before expiry, and once on a 401);
 *    the worker refreshes and persists on every start.
 *  - Lists wrap each row: `{ paging, Orders: [{ Order: {…} }] }`. An empty
 *    result can come back as 404 "No records found", so `trayList` reads a
 *    list 404 as an empty page.
 *  - Limits: 180 requests/minute and 10,000/day per store (50,000 for
 *    corporate stores).
 *
 * Replay policy: 401 and 429 were never processed, so any method may retry. A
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
/** Refresh this long before the stated expiry (Tray states it in store-local time). */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let session = null;
let refreshing = null;

function apiAddress() {
  const address = (process.env.TRAY_API_ADDRESS || "").trim().replace(/\/+$/, "");
  if (!address) {
    throw toolError("INTERNAL", "The Tray connection is not configured (missing API address).");
  }
  return address;
}

function currentSession() {
  if (!session) {
    const accessToken = (process.env.TRAY_ACCESS_TOKEN || "").trim();
    if (!accessToken) {
      throw toolError("INTERNAL", "The Tray connection is not configured (missing access token).");
    }
    const expiresAt = Date.parse(process.env.TRAY_ACCESS_EXPIRES_AT || "");
    session = {
      accessToken,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
      refreshToken: (process.env.TRAY_REFRESH_TOKEN || "").trim() || null,
    };
  }
  return session;
}

/**
 * Tray dates ("2026-12-07 14:58:21") carry no zone; they are Brasília time
 * (UTC-3). Null for empty or "0000-00-00" values.
 */
function parseTrayDate(value) {
  if (typeof value !== "string" || !value.trim() || value.startsWith("0000-00-00")) return null;
  const iso = value.trim().replace(" ", "T");
  const withTime = iso.includes("T") ? iso : `${iso}T00:00:00`;
  const ms = Date.parse(`${withTime}-03:00`);
  return Number.isFinite(ms) ? ms : null;
}

const AUTH_FAILED_MESSAGE =
  "Tray rejected the store's access key and it could not be renewed. The store owner must " +
  "reconnect Tray in Hay.chat (paste a new code from Meus aplicativos). Hand the conversation " +
  "to the team meanwhile.";

/** GET {api}/auth?refresh_token=… and keep the new tokens in memory. Single flight. */
async function refreshAccessToken() {
  if (refreshing) return refreshing;
  const current = currentSession();
  if (!current.refreshToken) throw toolError("AUTH_FAILED", AUTH_FAILED_MESSAGE);
  refreshing = (async () => {
    const url = new URL(`${apiAddress()}/auth`);
    url.searchParams.set("refresh_token", current.refreshToken);
    let response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      throw toolError("PROVIDER_DOWN", "The Tray store did not respond. Try again in a moment.", {
        details: { cause: err?.message || String(err) },
      });
    }
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok || !body?.access_token) {
      if (response.status === 429) {
        throw toolError("RATE_LIMITED", "Tray is throttling requests. Try again in a minute.");
      }
      if (response.status >= 500) {
        throw toolError("PROVIDER_DOWN", "The Tray store did not respond. Try again in a moment.");
      }
      throw toolError("AUTH_FAILED", AUTH_FAILED_MESSAGE, {
        details: { status: response.status },
      });
    }
    session = {
      accessToken: String(body.access_token),
      expiresAt: parseTrayDate(body.date_expiration_access_token),
      refreshToken: body.refresh_token ? String(body.refresh_token) : current.refreshToken,
    };
    console.error("[tray] access token refreshed");
  })();
  try {
    await refreshing;
  } finally {
    refreshing = null;
  }
}

async function freshAccessToken() {
  const current = currentSession();
  if (current.expiresAt !== null && Date.now() >= current.expiresAt - EXPIRY_MARGIN_MS) {
    await refreshAccessToken();
  }
  return currentSession().accessToken;
}

class TrayApiError extends ToolError {
  constructor(method, path, status, rawBody) {
    super(
      codeForHttpStatus(status, { idempotent: method === "GET" }),
      `Tray API ${method} ${path} failed: HTTP ${status}: ${describe(status, rawBody)}`,
      { details: { method, path, status } },
    );
    this.name = "TrayApiError";
    this.status = status;
  }
}

/** Human part of a Tray error body: `{ code, url, name, causes }` or `{ message }`. */
function describe(status, rawBody) {
  if (status === 401) return AUTH_FAILED_MESSAGE;
  if (!rawBody) return "(empty response body)";
  try {
    const parsed = JSON.parse(rawBody);
    const causes = Array.isArray(parsed?.causes)
      ? parsed.causes.join("; ")
      : typeof parsed?.causes === "string"
        ? parsed.causes
        : "";
    const parts = [parsed?.name, parsed?.message, causes]
      .filter((p) => typeof p === "string" && p)
      .join(" — ");
    return (parts || rawBody).slice(0, 400);
  } catch {
    return rawBody.slice(0, 400);
  }
}

/**
 * Call the store API and return the parsed JSON body.
 *
 * @param {string} method
 * @param {string} path - Path under the API address, e.g. "/orders/12/complete".
 * @param {{ query?: object, body?: object }} [options]
 */
async function trayApi(method, path, { query, body } = {}) {
  let attempt = 0;
  let renewed = false;
  while (true) {
    const url = new URL(`${apiAddress()}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === "") continue;
        url.searchParams.set(key, String(value));
      }
    }
    url.searchParams.set("access_token", await freshAccessToken());

    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json; charset=utf-8";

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
          ? "The Tray store did not respond. Try again in a moment."
          : "Tray did not confirm whether this change went through. Check the order before trying again.",
        { details: { method, path, cause: err?.message || String(err) } },
      );
    }

    // A 401 was not processed: renew the token once and replay, whatever the method.
    if (response.status === 401 && !renewed && currentSession().refreshToken) {
      renewed = true;
      await refreshAccessToken();
      continue;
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
    if (!response.ok) throw new TrayApiError(method, path, response.status, text);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw toolError("PROVIDER_REFUSED", `Tray returned a response that is not JSON for ${path}.`);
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
async function trayList(path, listKey, rowKey, query) {
  let data;
  try {
    data = await trayApi("GET", path, { query });
  } catch (err) {
    if (err instanceof TrayApiError && err.status === 404) return { items: [], total: 0 };
    throw err;
  }
  const rows = Array.isArray(data?.[listKey]) ? data[listKey] : [];
  const total = Number(data?.paging?.total);
  return {
    items: rows.map((row) => row?.[rowKey]).filter(Boolean),
    total: Number.isFinite(total) ? total : rows.length,
  };
}

/** Tests only: forget the in-memory tokens so the next call re-reads the env. */
function resetSession() {
  session = null;
  refreshing = null;
}

module.exports = { trayApi, trayList, TrayApiError, parseTrayDate, resetSession };
