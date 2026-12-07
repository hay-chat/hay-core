/**
 * Wake Commerce public API client (native `fetch`, no axios).
 *
 * API reference: https://wakecommerce.readme.io/ ("API Pública" guides and the
 * "Wake Commerce API" OpenAPI reference; server https://api.fbits.net, formerly Fbits).
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   WAKE_API_TOKEN   the store's API token (Configurações → Integrações → Tokens)
 *
 * API facts encoded here so tools don't have to care:
 *  - Auth is one header, `Authorization: Basic <token>`: the OpenAPI security scheme is an
 *    `Authorization` header with `x-bearer-format: basic`, and the token is sent as-is (not
 *    base64 of user:password).
 *  - Each token only reaches the resources the merchant ticked when creating it; a missing
 *    permission answers 401/403.
 *  - 120 requests per minute per endpoint group (Pedidos, Produtos, Usuários…). Past it the
 *    API answers 429 with `Retry-After` (seconds), and after 5 requests over the limit the
 *    token is blocked for one hour (docs/limite-de-requisicoes). So a 429 is retried at most
 *    once, and only when Retry-After is short; otherwise the tool says to wait.
 *  - Errors are `{ resultadoOperacao, codigo, mensagem }`, mostly with HTTP 422. "Not found"
 *    is 404 or a 422 with codigo 1509 (UsuarioInexistente), 15012 (ItemNaoEncontrado) or
 *    15141 (PedidoIdInvalido) (docs/codigos-de-erros-mapeados-na-api).
 *
 * Every failure is a ToolError from @hay/plugin-sdk/tool-errors; WakeApiError also keeps
 * the HTTP `status` and the Wake `codigo`. This client only issues GETs.
 */

const {
  ToolError,
  toolError,
  codeForHttpStatus,
  codeForNetworkFailure,
} = require("@hay/plugin-sdk/tool-errors");

const API_BASE = "https://api.fbits.net";
const MAX_SERVER_RETRIES = 2;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RATE_LIMIT_WAIT_MS = 5000;

/** Wake error codes that mean "no such record". */
const NOT_FOUND_CODES = new Set([1509, 15012, 15141]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function token() {
  const value = (process.env.WAKE_API_TOKEN || "").trim();
  if (!value) {
    throw toolError("INTERNAL", "The Wake Commerce connection is not configured (missing API token).");
  }
  return value;
}

/** The Authorization header value for a store token. */
function authorizationHeader(apiToken) {
  return `Basic ${apiToken}`;
}

function parseBody(rawBody) {
  if (!rawBody) return null;
  try {
    return JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
}

class WakeApiError extends ToolError {
  constructor(path, status, rawBody) {
    const body = parseBody(rawBody);
    const wakeCode = body && typeof body === "object" ? Number(body.codigo) || null : null;
    const notFound = status === 404 || (status === 422 && NOT_FOUND_CODES.has(wakeCode));
    super(
      notFound ? "NOT_FOUND" : codeForHttpStatus(status, { idempotent: true }),
      `Wake Commerce API GET ${path} failed: HTTP ${status}: ${describe(status, body)}`,
      { details: { path, status, wakeCode } },
    );
    this.name = "WakeApiError";
    this.status = status;
    this.wakeCode = wakeCode;
    this.notFound = notFound;
  }
}

function describe(status, body) {
  if (status === 401 || status === 403) {
    return (
      "the API token was refused or lacks permission for this resource. In the Wake panel open " +
      "Configurações → Integrações → Tokens, edit the Hay.chat token and tick read access to " +
      "Pedidos, Usuários and Produtos, or reconnect the plugin with a new token."
    );
  }
  if (status === 429) {
    return (
      "Wake Commerce is limiting requests (120 per minute per endpoint group). Wait a minute " +
      "before trying again; repeated attempts can block the token for an hour."
    );
  }
  if (body === null) return "(empty response body)";
  if (typeof body === "string") return body.slice(0, 400);
  if (typeof body.mensagem === "string" && body.mensagem) return body.mensagem;
  return JSON.stringify(body).slice(0, 400);
}

/**
 * GET a Wake Commerce path and return `{ data, headers }` (data null when empty).
 *
 * @param {string} path - Path from the host, e.g. "/pedidos/2042".
 * @param {object} [query]
 */
async function wakeGetWithHeaders(path, query) {
  const apiToken = token();
  const url = new URL(API_BASE + path);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  const headers = { Authorization: authorizationHeader(apiToken), Accept: "application/json" };

  let serverRetries = 0;
  let rateLimitRetried = false;
  while (true) {
    let response;
    try {
      response = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
    } catch (err) {
      if (serverRetries < MAX_SERVER_RETRIES) {
        serverRetries += 1;
        await sleep(Math.pow(2, serverRetries) * 250);
        continue;
      }
      throw toolError(
        codeForNetworkFailure({ idempotent: true }),
        "Wake Commerce did not respond. Try again in a moment.",
        { details: { path, cause: err?.message || String(err) } },
      );
    }

    if (response.status === 429 && !rateLimitRetried) {
      const retryAfter = Number(response.headers.get("retry-after"));
      if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter * 1000 <= MAX_RATE_LIMIT_WAIT_MS) {
        rateLimitRetried = true;
        console.error(`[wake] rate limited; retrying once after ${retryAfter}s`);
        await sleep(retryAfter * 1000);
        continue;
      }
    }
    if (response.status >= 500 && serverRetries < MAX_SERVER_RETRIES) {
      serverRetries += 1;
      console.error(`[wake] retry ${serverRetries}/${MAX_SERVER_RETRIES} after HTTP ${response.status}`);
      await sleep(Math.pow(2, serverRetries) * 500);
      continue;
    }

    const text = await response.text();
    if (!response.ok) throw new WakeApiError(path, response.status, text);
    return { data: parseBody(text), headers: response.headers };
  }
}

/** Encode a value for one path segment; "@" stays literal (RFC 3986 allows it in paths). */
function pathSegment(value) {
  return encodeURIComponent(String(value)).replace(/%40/g, "@");
}

/** GET a Wake Commerce path and return the parsed body. */
async function wakeGet(path, query) {
  return (await wakeGetWithHeaders(path, query)).data;
}

module.exports = { wakeGet, wakeGetWithHeaders, pathSegment, authorizationHeader, WakeApiError, API_BASE };
