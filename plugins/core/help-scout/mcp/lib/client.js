/**
 * Help Scout HTTP client (native `fetch`) for the Inbox API 2.0 and the Docs API.
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   HELPSCOUT_ACCESS_TOKEN   OAuth access token of the connected user (Connect with Help Scout)
 *   HELPSCOUT_APP_ID         App ID of the merchant's own app (client-credentials mode)
 *   HELPSCOUT_APP_SECRET     App Secret of that app
 *   HELPSCOUT_DOCS_API_KEY   optional Docs API key (Docs search)
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; HelpScoutApiError
 * additionally keeps the HTTP `status` and a `notFound` flag.
 *
 * Retries: a 429 is retried for any method (Help Scout did not process it), a
 * transport error or 5xx only for GET. A write that times out or gets a 5xx may
 * have gone through, so it is OUTCOME_UNKNOWN and never replayed.
 *
 * @see https://developer.helpscout.com/mailbox-api/overview/authentication/
 * @see https://developer.helpscout.com/mailbox-api/overview/rate-limiting/
 * @see https://developer.helpscout.com/mailbox-api/overview/errors/
 * @see https://developer.helpscout.com/docs-api/
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_BASE = "https://api.helpscout.net";
const TOKEN_URL = `${API_BASE}/v2/oauth2/token`;
const DOCS_BASE = "https://docsapi.helpscout.net";
const MAX_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;
/** Mint a new client-credentials token this long before the current one expires. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const env = (name) => (process.env[name] || "").trim();

class HelpScoutApiError extends ToolError {
  constructor({ service, path, status, rawBody, idempotent }) {
    const code =
      status === 412 ? "PRECONDITION" : codeForHttpStatus(status, { idempotent: idempotent });
    super(code, providerMessage(service, status, rawBody), { details: { path, status } });
    this.name = "HelpScoutApiError";
    this.status = status;
    this.notFound = status === 404 || status === 410;
  }
}

/** The human part of a Help Scout error body (`{ message, _embedded.errors[] }` or `{ error }`). */
function providerMessage(service, status, rawBody) {
  const docs = service === "docs";
  if (status === 401) {
    return docs
      ? "Help Scout rejected the Docs API key. The merchant needs to copy a current key from " +
          "Help Scout (Your Profile → Security and Access → Docs API) into the plugin settings."
      : "Help Scout rejected the connection (the access was revoked, the app credentials " +
          "changed, or the connected user is no longer active). The merchant needs to reconnect " +
          "Help Scout in the plugin settings.";
  }
  if (status === 403) {
    return (
      "The connected Help Scout user is not allowed to do this (a missing permission or no " +
      "access to this inbox). The merchant can grant the permission in Help Scout, or connect " +
      "with a user who has it."
    );
  }
  if (status === 412) {
    return (
      "Help Scout refused to add to this conversation: it has reached its 100-thread limit or " +
      "is locked by the account's policy for old conversations. Start a new conversation " +
      "instead (helpscout_create_conversation)."
    );
  }
  if (status === 429) {
    return "Help Scout is limiting requests for this account. Try again in a minute.";
  }
  if (!rawBody) return `Help Scout answered HTTP ${status} with no details.`;
  try {
    const parsed = JSON.parse(rawBody);
    const fieldErrors = (parsed?._embedded?.errors || []).map((e) =>
      e?.path ? `${e.path}: ${e.message}` : e?.message,
    );
    const parts = [parsed?.message, parsed?.error, ...fieldErrors]
      .filter((p) => typeof p === "string" && p)
      .filter((p, i, all) => all.indexOf(p) === i);
    if (parts.length) return `Help Scout refused: ${parts.join(" — ")}`;
    return `Help Scout answered HTTP ${status}.`;
  } catch {
    // An HTML error page says nothing useful to the agent.
    return `Help Scout answered HTTP ${status}.`;
  }
}

// ── Authentication ───────────────────────────────────────────────────────────

/** Client-credentials token minted for the merchant's own app, cached per process. */
let appToken = null;

function connectionMode() {
  if (env("HELPSCOUT_ACCESS_TOKEN")) return "oauth";
  if (env("HELPSCOUT_APP_ID") && env("HELPSCOUT_APP_SECRET")) return "app";
  return null;
}

/** POST the client-credentials grant (form-encoded) and return the token. */
async function mintAppToken(appId, appSecret) {
  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: appId,
        client_secret: appSecret,
      }).toString(),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    throw toolError("PROVIDER_DOWN", "Help Scout did not respond. Try again in a moment.", {
      details: { path: "/v2/oauth2/token", cause: err?.message || String(err) },
    });
  }
  const text = await response.text();
  if (!response.ok) {
    if (response.status === 400 || response.status === 401) {
      throw toolError(
        "AUTH_FAILED",
        "Help Scout rejected the App ID or App Secret. The merchant needs to check them in " +
          "Help Scout (Your Profile → My Apps) and save them again in the plugin settings.",
        { details: { status: response.status } },
      );
    }
    throw new HelpScoutApiError({
      service: "inbox",
      path: "/v2/oauth2/token",
      status: response.status,
      rawBody: text,
      idempotent: true,
    });
  }
  const parsed = JSON.parse(text || "{}");
  if (!parsed.access_token) {
    throw toolError("PROVIDER_DOWN", "Help Scout returned no access token. Try again later.");
  }
  // Help Scout tokens last 2 days (expires_in 172800).
  const lifetimeMs = (Number(parsed.expires_in) || 172800) * 1000;
  return { token: parsed.access_token, expiresAt: Date.now() + lifetimeMs };
}

async function accessToken({ renew = false } = {}) {
  const mode = connectionMode();
  if (mode === "oauth") return env("HELPSCOUT_ACCESS_TOKEN");
  if (mode !== "app") {
    throw toolError("INTERNAL", "The Help Scout connection is not configured.");
  }
  if (renew || !appToken || appToken.expiresAt - TOKEN_MARGIN_MS <= Date.now()) {
    appToken = await mintAppToken(env("HELPSCOUT_APP_ID"), env("HELPSCOUT_APP_SECRET"));
  }
  return appToken.token;
}

function docsAuthorization() {
  const key = env("HELPSCOUT_DOCS_API_KEY");
  if (!key) {
    throw toolError(
      "PRECONDITION",
      "Docs search is not set up: the merchant has not added a Help Scout Docs API key.",
    );
  }
  // The key is the Basic-auth username; the password is any dummy value.
  return `Basic ${Buffer.from(`${key}:X`).toString("base64")}`;
}

// ── Requests ─────────────────────────────────────────────────────────────────

function buildUrl(base, path, query) {
  const url = new URL(base + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

function retryWait(response, attempt) {
  if (response.status === 429) {
    const seconds = Number(
      response.headers.get("x-ratelimit-retry-after") || response.headers.get("retry-after"),
    );
    if (seconds > 0) return Math.min(seconds * 1000, 5000);
  }
  return Math.pow(2, attempt) * 400;
}

/**
 * One request with the retry policy above.
 *
 * @param {{ service: "inbox" | "docs", method?: string, path: string,
 *   query?: Record<string, unknown>, body?: unknown }} request
 * @returns {Promise<{ status: number, data: any, resourceId: string | null }>}
 */
async function request({ service, method = "GET", path, query, body }) {
  const idempotent = method === "GET";
  const url = buildUrl(service === "docs" ? DOCS_BASE : API_BASE, path, query);
  let renewed = false;
  let attempt = 0;

  while (true) {
    const headers = {
      Accept: "application/json",
      Authorization:
        service === "docs" ? docsAuthorization() : `Bearer ${await accessToken()}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      if (idempotent && attempt < MAX_RETRIES) {
        attempt += 1;
        await sleep(Math.pow(2, attempt) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent }),
        idempotent
          ? "Help Scout did not respond. Try again in a moment."
          : "Help Scout did not answer, so it is unknown whether the change was made. Check " +
              "the conversation before trying again.",
        { details: { path, cause: err?.message || String(err) } },
      );
    }

    // A client-credentials token can expire mid-process: mint a new one once.
    if (response.status === 401 && service === "inbox" && !renewed && connectionMode() === "app") {
      renewed = true;
      await accessToken({ renew: true });
      continue;
    }

    const retryable = response.status === 429 || (idempotent && response.status >= 500);
    if (retryable && attempt < MAX_RETRIES) {
      attempt += 1;
      await sleep(retryWait(response, attempt));
      continue;
    }

    const text = await response.text();
    if (!response.ok) {
      throw new HelpScoutApiError({ service, path, status: response.status, rawBody: text, idempotent });
    }
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw toolError("PROVIDER_DOWN", "Help Scout returned a response that is not JSON.", {
          details: { path, status: response.status },
        });
      }
    }
    return { status: response.status, data, resourceId: response.headers.get("resource-id") };
  }
}

/** GET an Inbox API path and return the parsed body. */
async function hsGet(path, query) {
  return (await request({ service: "inbox", path, query })).data;
}

/** POST/PUT/PATCH an Inbox API path; returns `{ data, resourceId }`. */
async function hsWrite(method, path, body) {
  const { data, resourceId } = await request({ service: "inbox", method, path, body });
  return { data, resourceId };
}

/** GET a Docs API path and return the parsed body. */
async function docsGet(path, query) {
  return (await request({ service: "docs", path, query })).data;
}

/** For tests: forget the cached client-credentials token. */
function resetTokenCache() {
  appToken = null;
}

module.exports = {
  hsGet,
  hsWrite,
  docsGet,
  resetTokenCache,
  HelpScoutApiError,
  API_BASE,
  DOCS_BASE,
  TOKEN_URL,
};
