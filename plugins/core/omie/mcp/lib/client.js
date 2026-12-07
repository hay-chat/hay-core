/**
 * Omie API client, native `fetch`.
 *
 * Omie is SOAP underneath with a JSON form: every call is a POST to the
 * service's URL with `{ call, app_key, app_secret, param: [ {...} ] }`
 * (https://ajuda.omie.com.br/pt-BR/articles/5412721-caracteristicas-e-recomendacoes).
 * Service list: https://developer.omie.com.br/service-list/ ; each service URL
 * (e.g. https://app.omie.com.br/api/v1/geral/clientes/) documents its methods.
 *
 * Env (injected by the plugin worker, read at call time so tests can require
 * the module without credentials):
 *   OMIE_APP_KEY, OMIE_APP_SECRET  the company's integration keys
 *
 * Consumption rules, from
 * https://ajuda.omie.com.br/pt-BR/articles/8112984-limites-de-consumo-da-api-do-omie :
 *  - 240 requests a minute and 4 at the same time per IP + app key + method
 *    (Trial / FIT apps: 60 a minute and 100 / 500 a day).
 *  - Asking for the same record twice within 60 s: only the first answers; the
 *    next ones get a "request already made" error ("requisição redundante").
 *  - Errors keep counting: the 10th failing request for the same IP + app key +
 *    method inside the window blocks that method for 30 minutes (HTTP 425).
 *
 * So this client, per method:
 *  - caches every answer (found or "no records") for 90 s and serves repeats
 *    from the cache, and keeps it 10 minutes as a fallback for a redundant-request
 *    refusal;
 *  - runs at most 2 requests at once;
 *  - stops calling a method for 60 s after 5 failures inside a minute, well
 *    before Omie's 10, and for 30 minutes after a 425;
 *  - retries once on 429, a network error or a 5xx without an Omie fault (all
 *    calls here are reads).
 * Errors come back as HTTP 500 with `{ faultstring, faultcode }`
 * (https://ajuda.omie.com.br/pt-BR/articles/8001888-tratando-os-erros-de-api).
 */

const { ToolError, toolError } = require("@hay/plugin-sdk/tool-errors");

const BASE_URL = "https://app.omie.com.br/api/v1";
const TIMEOUT_MS = 30000;
const FRESH_MS = 90_000;
const STALE_MS = 10 * 60_000;
const FAILURE_WINDOW_MS = 60_000;
const MAX_FAILURES_PER_WINDOW = 5;
const COOLDOWN_MS = 60_000;
const BLOCKED_MS = 30 * 60_000;
const MAX_IN_FLIGHT = 2;
const MAX_RETRY_WAIT_MS = 5000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Per-process state. Exported through `resetClientState` for tests. */
const cache = new Map(); // key -> { at, value }
const methods = new Map(); // "service/call" -> { inFlight, queue, failures, pausedUntil }

function resetClientState() {
  cache.clear();
  methods.clear();
}

function methodState(name) {
  let state = methods.get(name);
  if (!state) {
    state = { inFlight: 0, queue: [], failures: [], pausedUntil: 0 };
    methods.set(name, state);
  }
  return state;
}

function credentials() {
  const appKey = (process.env.OMIE_APP_KEY || "").trim();
  const appSecret = (process.env.OMIE_APP_SECRET || "").trim();
  if (!appKey || !appSecret) {
    throw toolError(
      "INTERNAL",
      "The Omie connection is not configured (no App Key / App Secret). Add them in the plugin " +
        "settings.",
    );
  }
  return { appKey, appSecret };
}

/** Thrown when Omie answers that the record or page does not exist. */
class OmieNotFound extends ToolError {
  constructor(message, details) {
    super("NOT_FOUND", message, { details });
    this.name = "ToolError";
    this.notFound = true;
  }
}

const NOT_FOUND_PATTERN =
  /n[ãa]o existem registros|n[ãa]o (est[áa] )?cadastrad|n[ãa]o encontrad|n[ãa]o localizad/i;
const REDUNDANT_PATTERN = /redundante|j[áa] foi (realizad|solicitad|consultad|processad)/i;
const AUTH_PATTERN =
  /chave de acesso|app_key|app_secret|aplicativo (n[ãa]o|inv[áa]lid|bloquead)|application key/i;

/** The human part of an Omie error body. */
function faultOf(body) {
  if (!body || typeof body !== "object") return null;
  const text = body.faultstring || body.description || body.message || body.error;
  if (typeof text !== "string" || !text.trim()) return null;
  return {
    message: decodeEntities(text.replace(/^\s*ERROR:\s*/i, "").trim()),
    code: body.faultcode || body.code || body.status || null,
  };
}

/** Omie escapes & < > ' " | in every string it returns. */
function decodeEntities(value) {
  if (typeof value !== "string" || !value.includes("&")) return value;
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#124;?/g, "|")
    .replace(/&amp;/g, "&");
}

function decodeDeep(value) {
  if (typeof value === "string") return decodeEntities(value);
  if (Array.isArray(value)) return value.map(decodeDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeDeep(v);
    return out;
  }
  return value;
}

const rateLimited = (message, details) => toolError("RATE_LIMITED", message, { details });

function pauseMessage(state, now) {
  const seconds = Math.max(1, Math.ceil((state.pausedUntil - now) / 1000));
  return seconds > 120
    ? `Omie has paused this kind of request for this account (about ${Math.ceil(seconds / 60)} ` +
        "minutes) after repeated errors. Tell the customer the team will follow up, and hand off."
    : `Omie is limiting this kind of request right now. Wait about ${seconds} seconds before ` +
        "trying again, or hand off to the team.";
}

function recordFailure(state, now = Date.now()) {
  state.failures = state.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
  state.failures.push(now);
  if (state.failures.length >= MAX_FAILURES_PER_WINDOW) {
    state.pausedUntil = Math.max(state.pausedUntil, now + COOLDOWN_MS);
    state.failures = [];
  }
}

async function acquire(state) {
  if (state.inFlight < MAX_IN_FLIGHT) {
    state.inFlight += 1;
    return;
  }
  await new Promise((resolve) => state.queue.push(resolve));
  state.inFlight += 1;
}

function release(state) {
  state.inFlight -= 1;
  const next = state.queue.shift();
  if (next) next();
}

function retryWait(response) {
  const seconds = Number(response.headers?.get?.("retry-after"));
  return seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_WAIT_MS) : 2000;
}

/**
 * Call an Omie method and return its parsed answer. Throws a ToolError
 * (OmieNotFound when Omie says the record or page does not exist).
 *
 * @param {string} service - e.g. "geral/clientes"
 * @param {string} call - e.g. "ListarClientes"
 * @param {Record<string, unknown>} param - the method's request object
 */
async function omieCall(service, call, param = {}) {
  const name = `${service}/${call}`;
  const key = `${name}|${JSON.stringify(param)}`;
  const now = Date.now();

  const cached = cache.get(key);
  if (cached && now - cached.at < FRESH_MS) return settle(cached.value);

  const state = methodState(name);
  if (now < state.pausedUntil) {
    throw rateLimited(pauseMessage(state, now), { method: call });
  }

  await acquire(state);
  try {
    const value = await request(service, call, param, state, cached);
    cache.set(key, { at: Date.now(), value });
    return settle(value);
  } finally {
    release(state);
  }
}

/** Cached values are `{ ok }` or `{ notFound }`; replay them the same way. */
function settle(value) {
  if (value.notFound) throw new OmieNotFound(value.notFound.message, value.notFound.details);
  return structuredClone(value.ok);
}

async function request(service, call, param, state, cached) {
  const { appKey, appSecret } = credentials();
  const url = `${BASE_URL}/${service}/`;
  const body = JSON.stringify({ call, app_key: appKey, app_secret: appSecret, param: [param] });

  let attempt = 0;
  while (true) {
    attempt += 1;
    let response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (attempt < 2) {
        await sleep(1000);
        continue;
      }
      recordFailure(state);
      throw toolError("PROVIDER_DOWN", "Omie did not respond. Try again in a moment.", {
        details: { method: call, cause: err?.message || String(err) },
      });
    }

    const status = response.status;
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    const fault = faultOf(parsed);

    if (status === 425) {
      state.pausedUntil = Date.now() + BLOCKED_MS;
      throw rateLimited(
        "Omie has blocked this kind of request for this account for 30 minutes after repeated " +
          "errors. Tell the customer the team will follow up, and hand off.",
        { method: call, status },
      );
    }
    if (status === 429 || (fault && /too many requests/i.test(fault.message))) {
      if (attempt < 2) {
        await sleep(retryWait(response));
        continue;
      }
      recordFailure(state);
      throw rateLimited("Omie is limiting requests for this account. Try again in a minute.", {
        method: call,
      });
    }
    if (status === 406) {
      throw toolError(
        "SCOPE_MISSING",
        "This Omie app does not have the API add-on contracted. The merchant needs to enable it " +
          "in Omie (Meus Aplicativos) before the agent can read data.",
        { details: { method: call, status } },
      );
    }
    if (status === 204) {
      throw toolError(
        "SCOPE_MISSING",
        "The API add-on is not active for this Omie app. The merchant needs to activate it in " +
          "Omie (Meus Aplicativos).",
        { details: { method: call, status } },
      );
    }
    if (status === 401 || status === 403 || (fault && AUTH_PATTERN.test(fault.message))) {
      throw toolError(
        "AUTH_FAILED",
        "Omie refused the App Key / App Secret. The merchant needs to copy them again from " +
          "Omie (Meus Aplicativos) into the plugin settings.",
        { details: { method: call, status } },
      );
    }

    if (fault) {
      recordFailure(state);
      if (REDUNDANT_PATTERN.test(fault.message)) {
        if (cached && Date.now() - cached.at < STALE_MS) return cached.value;
        throw rateLimited(
          "Omie only answers the same question once a minute. Wait about a minute before " +
            "asking for this record again.",
          { method: call },
        );
      }
      if (NOT_FOUND_PATTERN.test(fault.message)) {
        return { notFound: { message: fault.message, details: { method: call } } };
      }
      throw toolError("PROVIDER_REFUSED", `Omie refused: ${fault.message}`, {
        details: { method: call, faultcode: fault.code },
      });
    }

    if (status >= 500 || (status >= 200 && status < 300 && parsed === null)) {
      if (attempt < 2) {
        await sleep(1000);
        continue;
      }
      recordFailure(state);
      throw toolError("PROVIDER_DOWN", "Omie is not answering properly. Try again in a moment.", {
        details: { method: call, status },
      });
    }
    if (status < 200 || status >= 300) {
      recordFailure(state);
      throw toolError("PROVIDER_REFUSED", `Omie answered HTTP ${status}.`, {
        details: { method: call, status },
      });
    }
    return { ok: decodeDeep(parsed) };
  }
}

/** omieCall that answers null instead of throwing when Omie has no such record. */
async function omieCallOrNull(service, call, param) {
  try {
    return await omieCall(service, call, param);
  } catch (err) {
    if (err && err.notFound) return null;
    throw err;
  }
}

module.exports = {
  omieCall,
  omieCallOrNull,
  resetClientState,
  decodeEntities,
  BASE_URL,
  MAX_FAILURES_PER_WINDOW,
};
