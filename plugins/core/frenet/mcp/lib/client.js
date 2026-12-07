/**
 * Frenet REST client (native `fetch`).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   FRENET_TOKEN  the merchant's Frenet API token (painel.frenet.com.br)
 *
 * Verified against the public OpenAPI documents on https://docs.frenet.com.br:
 *  - server https://api.frenet.com.br, auth by a `token` request header
 *  - GET  /shipping/info          services linked to the token (reference/getshippinginfo)
 *  - POST /shipping/quote         freight quote                 (reference/calculateshippingquote)
 *  - POST /tracking/trackinginfo  tracking events               (reference/trackorder)
 *  - GET  /CEP/Address/{cep}      address of a CEP              (reference/getaddressbycep)
 *  - Errors (docs/erros): 401 invalid token, 403 no permission, 500 Frenet error.
 *
 * TODO(verify): the shape of error bodies is not documented; `providerMessage`
 * reads the usual `Message` / `message` / `ErrorMessage` / `Msg` fields. No rate
 * limit is documented either; 429 is handled the generic way.
 *
 * None of these calls change anything at Frenet (a quote is a POST but has no
 * side effect), so a network error, a 429 or a 5xx is retried once.
 */

const { toolError, codeForHttpStatus } = require("@hay/plugin-sdk/tool-errors");

const API_HOST = "https://api.frenet.com.br";
const TIMEOUT_MS = 20000;
const RETRY_DELAY_MS = 400;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function token() {
  const value = (process.env.FRENET_TOKEN || "").trim();
  if (!value) {
    throw toolError("INTERNAL", "The Frenet connection is not configured (missing API token).");
  }
  return value;
}

/** The human text of a Frenet error body, or "". */
function providerMessage(data) {
  if (!data || typeof data !== "object") return typeof data === "string" ? data.slice(0, 300) : "";
  const parts = [data.Message, data.message, data.ErrorMessage, data.Msg, data.error]
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => p.trim());
  return [...new Set(parts)].join(" ").slice(0, 300);
}

const RECONNECT =
  "The store team has to update the Frenet token in the plugin settings; until then Frenet " +
  "is unavailable here.";

function httpError(status, data, path) {
  const said = providerMessage(data);
  const details = { path, status, ...(said ? { frenetMessage: said } : {}) };
  if (status === 401) {
    return toolError("AUTH_FAILED", `Frenet rejected the API token. ${RECONNECT}`, { details });
  }
  if (status === 403) {
    return toolError(
      "SCOPE_MISSING",
      `Frenet refused access to this resource${said ? ` (${said})` : ""}. ${RECONNECT}`,
      { details },
    );
  }
  if (status === 429) {
    return toolError("RATE_LIMITED", "Frenet is limiting requests. Try again in a moment.", {
      details,
    });
  }
  if (status >= 500) {
    return toolError("PROVIDER_DOWN", "Frenet is unavailable right now. Try again in a moment.", {
      details,
    });
  }
  return toolError(
    codeForHttpStatus(status, { idempotent: true }),
    `Frenet refused the request${said ? `: ${said}` : ` (HTTP ${status})`}.`,
    { details },
  );
}

/**
 * Call Frenet and return the parsed JSON body of a 2xx answer.
 * HTTP errors become ToolErrors; 404 is returned as `null` when `allowNotFound`.
 *
 * @param {"GET"|"POST"} method
 * @param {string} path - beginning with "/"
 * @param {{ body?: object, allowNotFound?: boolean }} [options]
 */
async function frenet(method, path, { body, allowNotFound = false } = {}) {
  const headers = {
    token: token(),
    Accept: "application/json",
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
  };
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(API_HOST + path, {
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
      throw toolError("PROVIDER_DOWN", "Frenet did not respond. Try again in a moment.", {
        details: { path, cause: err?.message || String(err) },
      });
    }
    if ((response.status === 429 || response.status >= 500) && attempt === 0) {
      const retryAfter = Number(response.headers.get("retry-after"));
      await sleep(retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : RETRY_DELAY_MS);
      continue;
    }
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (response.status === 404 && allowNotFound) return null;
    if (!response.ok) throw httpError(response.status, data, path);
    if (text && data === null) {
      throw toolError("PROVIDER_DOWN", "Frenet returned a response that is not JSON. Try again.", {
        details: { path, status: response.status },
      });
    }
    return data;
  }
}

module.exports = { frenet, providerMessage, API_HOST };
