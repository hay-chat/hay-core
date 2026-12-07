/**
 * Loggi REST client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   LOGGI_CLIENT_ID / LOGGI_CLIENT_SECRET  Hay.chat's Loggi integrator credentials
 *   LOGGI_INTEGRATION_CODE                 the merchant's integration code
 *
 * Verified against https://docs.api.loggi.com (OpenAPI documents):
 *  - servers https://api.loggi.com (production), https://stg.api.loggi.com (staging)
 *  - POST /v2/oauth2/token  body { client_id, client_secret } (JSON)
 *      → { idToken, expiresIn } (expiresIn: seconds, as a string; "300" in the v1 example)
 *      reference/authenticatev2
 *  - POST /v1/integrator/activate?integration_code=&active=true
 *      → { companyId }  (the integrator ↔ company handshake)       reference/createintegratorcompany
 *  - GET  /v1/companies/{company_id}/packages/{tracking_code}/tracking   reference/trackpackagetrackingcode
 *  - POST /v1/companies/{company_id}/quotations                          reference/quote
 *  - Errors: { code, message, details } with gRPC-style codes; 401 (16), 403 (7),
 *    404 (5), 429 (8), 500 (13), 503 (14)                                 reference/orientações
 *
 * Loggi asks integrators never to collect a merchant's own client_id /
 * client_secret: the integrator authenticates with its own credentials and
 * the merchant gives only an integration code, exchanged for the companyId.
 *
 * The access token is short-lived (minutes). It is fetched here, kept in
 * memory until shortly before it expires, fetched again once when the API
 * answers 401, and never logged or returned.
 *
 * TODO(verify): the docs declare an OAuth2 security scheme but do not show the
 * header value; the token is sent as `Authorization: Bearer <idToken>`.
 *
 * Every call made here is safe to replay (tracking and quotes read, activate
 * sets a flag), so a network error, a 429 or a 5xx is retried once.
 */

const { toolError, codeForHttpStatus } = require("@hay/plugin-sdk/tool-errors");

const API_HOST = "https://api.loggi.com";
const TIMEOUT_MS = 20000;
const RETRY_DELAY_MS = 400;
const MAX_RETRY_AFTER_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @type {{ key: string, token: string, expiresAt: number } | null} */
let cachedToken = null;
/** @type {{ key: string, companyId: string } | null} */
let cachedCompany = null;

function resetCache() {
  cachedToken = null;
  cachedCompany = null;
}

const RECONNECT =
  "The store team has to check the Loggi connection on the plugin page; until then Loggi is " +
  "unavailable here.";

function env(name) {
  return (process.env[name] || "").trim();
}

function credentials() {
  const clientId = env("LOGGI_CLIENT_ID");
  const clientSecret = env("LOGGI_CLIENT_SECRET");
  if (!clientId || !clientSecret) {
    throw toolError(
      "AUTH_FAILED",
      "This Hay.chat installation has no Loggi integrator credentials. " + RECONNECT,
    );
  }
  return { clientId, clientSecret };
}

function integrationCode() {
  const code = env("LOGGI_INTEGRATION_CODE");
  if (!code) {
    throw toolError("AUTH_FAILED", `The Loggi integration code is missing. ${RECONNECT}`);
  }
  return code;
}

/** The human text of a Loggi error body (`message`, or a problem+json `detail`/`title`), or "". */
function providerMessage(data) {
  if (!data || typeof data !== "object") return typeof data === "string" ? data.slice(0, 300) : "";
  const parts = [data.message, data.detail, data.title]
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => p.trim());
  const violations = (Array.isArray(data.details) ? data.details : [])
    .flatMap((d) => (Array.isArray(d?.fieldViolations) ? d.fieldViolations : []))
    .map((v) => [v?.field, v?.description].filter((s) => typeof s === "string").join(": "))
    .filter(Boolean);
  return [...new Set([...parts, ...violations])].join(" ").slice(0, 300);
}

function httpError(status, data, path) {
  const said = providerMessage(data);
  const details = { path, status, ...(said ? { loggiMessage: said } : {}) };
  if (status === 401) {
    return toolError("AUTH_FAILED", `Loggi rejected Hay.chat's credentials. ${RECONNECT}`, {
      details,
    });
  }
  if (status === 403) {
    return toolError(
      "SCOPE_MISSING",
      "Loggi refused access for this store. The integration may be switched off or the " +
        `integration code may belong to another account. ${RECONNECT}`,
      { details },
    );
  }
  if (status === 429) {
    return toolError("RATE_LIMITED", "Loggi is limiting requests. Try again in a moment.", {
      details,
    });
  }
  if (status >= 500) {
    return toolError("PROVIDER_DOWN", "Loggi is unavailable right now. Try again in a moment.", {
      details,
    });
  }
  return toolError(
    codeForHttpStatus(status, { idempotent: true }),
    `Loggi refused the request${said ? `: ${said}` : ` (HTTP ${status})`}.`,
    { details },
  );
}

function retryDelay(response) {
  const header = Number(response.headers?.get?.("retry-after"));
  return header > 0 ? Math.min(header * 1000, MAX_RETRY_AFTER_MS) : RETRY_DELAY_MS;
}

/**
 * One HTTP exchange with a single retry on network errors, 429 and 5xx.
 * Returns `{ status, data }`; the body is parsed JSON or null.
 */
async function send(url, init, path) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      if (attempt === 0) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw toolError("PROVIDER_DOWN", "Loggi did not respond. Try again in a moment.", {
        details: { path, cause: err?.message || String(err) },
      });
    }
    if ((response.status === 429 || response.status >= 500) && attempt === 0) {
      await sleep(retryDelay(response));
      continue;
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (response.ok && text && data === null) {
      throw toolError("PROVIDER_DOWN", "Loggi returned a response that is not JSON. Try again.", {
        details: { path, status: response.status },
      });
    }
    return { status: response.status, ok: response.ok, data };
  }
}

/** Seconds → ms of cache life, kept short of the real expiry. */
function cacheLifeMs(expiresIn) {
  const seconds = Number(expiresIn);
  const ttl = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 60000;
  return ttl - Math.min(60000, ttl / 5);
}

/** A valid access token, from the cache or freshly fetched. Never logged. */
async function accessToken({ force = false } = {}) {
  const { clientId, clientSecret } = credentials();
  if (!force && cachedToken && cachedToken.key === clientId && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token;
  }
  const path = "/v2/oauth2/token";
  const { status, ok, data } = await send(
    API_HOST + path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
    },
    path,
  );
  // A wrong client id/secret is a 400 problem+json or a 401: both mean the credentials.
  if (status === 400 || status === 401 || status === 403) {
    throw toolError("AUTH_FAILED", `Loggi rejected Hay.chat's integrator credentials. ${RECONNECT}`, {
      details: { path, status },
    });
  }
  if (!ok) throw httpError(status, data, path);
  const token = typeof data?.idToken === "string" ? data.idToken.trim() : "";
  if (!token) {
    throw toolError("PROVIDER_DOWN", "Loggi did not return an access token. Try again.", {
      details: { path, status },
    });
  }
  cachedToken = { key: clientId, token, expiresAt: Date.now() + cacheLifeMs(data.expiresIn) };
  return token;
}

/**
 * Authenticated request. A 401 drops the cached token and retries once with a
 * new one (the request was refused, so replaying it is safe).
 */
async function authorized(method, path, { query, body } = {}) {
  const url = new URL(API_HOST + path);
  for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));
  let token = await accessToken();
  for (let reauthorized = false; ; reauthorized = true) {
    const result = await send(
      url.toString(),
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      path,
    );
    if (result.status === 401 && !reauthorized) {
      token = await accessToken({ force: true });
      continue;
    }
    return result;
  }
}

/**
 * The merchant's Loggi companyId, from the integrator handshake (POST
 * /v1/integrator/activate with active=true), cached for the process.
 */
async function companyId() {
  const code = integrationCode();
  const key = `${env("LOGGI_CLIENT_ID")}|${code}`;
  if (cachedCompany && cachedCompany.key === key) return cachedCompany.companyId;
  const path = "/v1/integrator/activate";
  const { status, ok, data } = await authorized("POST", path, {
    query: { integration_code: code, active: "true" },
  });
  if (status === 404 || status === 400) {
    throw toolError(
      "AUTH_FAILED",
      `Loggi did not recognise the store's integration code. ${RECONNECT}`,
      { details: { path, status } },
    );
  }
  if (!ok) throw httpError(status, data, path);
  const id = data?.companyId;
  if ((typeof id !== "number" && typeof id !== "string") || !String(id).trim()) {
    throw toolError("PROVIDER_DOWN", "Loggi did not return the store's company id. Try again.", {
      details: { path, status },
    });
  }
  cachedCompany = { key, companyId: String(id).trim() };
  return cachedCompany.companyId;
}

/**
 * Call a company-scoped Loggi endpoint and return the parsed JSON body of a
 * 2xx answer. `path` starts after `/v1/companies/{company_id}`.
 * HTTP errors become ToolErrors; 404 is returned as `null` when `allowNotFound`.
 *
 * @param {"GET"|"POST"} method
 * @param {string} path - e.g. "/packages/AM1007503594LG/tracking"
 * @param {{ body?: object, allowNotFound?: boolean }} [options]
 */
async function loggi(method, path, { body, allowNotFound = false } = {}) {
  const company = await companyId();
  const fullPath = `/v1/companies/${encodeURIComponent(company)}${path}`;
  const { status, ok, data } = await authorized(method, fullPath, { body });
  if (status === 404 && allowNotFound) return null;
  if (!ok) throw httpError(status, data, fullPath);
  return data;
}

module.exports = {
  loggi,
  accessToken,
  companyId,
  providerMessage,
  resetCache,
  cacheLifeMs,
  API_HOST,
};
