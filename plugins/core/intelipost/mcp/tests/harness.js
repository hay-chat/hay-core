/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.registerTool(...)` registrations and lets tests call a tool with zod
 * validation applied (so schema mistakes fail too) and the caller identity core
 * would send, plus a `fetch` stub driven by a small route table.
 */

const { z } = require("zod");

const STAFF = { trust: "staff" };
const NOBODY = { trust: "none" };

/** A customer core verified for the conversation (signed webchat, or a channel sender). */
function verified({ email = null, phone = null } = {}) {
  return { trust: "verified", source: "webchat_signature", externalId: "ext-1", email, phone };
}

function createFakeServer() {
  const tools = new Map();
  return {
    tools,
    registerTool(name, config, handler) {
      if (tools.has(name)) throw new Error(`duplicate tool ${name}`);
      tools.set(name, {
        description: config.description,
        shape: config.inputSchema || {},
        annotations: config.annotations,
        handler,
      });
    },
    /**
     * `customer`: the identity core sends with the call. Defaults to staff (the
     * dashboard playground), so tool behaviour is tested apart from identity.
     */
    async call(name, args = {}, customer = STAFF) {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      const parsed = z.object(t.shape).parse(args);
      const res = await t.handler(parsed, { _meta: { "chat.hay/customer": customer } });
      const text = res.content[0].text;
      return {
        isError: Boolean(res.isError),
        text,
        data: res.isError ? null : JSON.parse(text),
        error: res.isError ? JSON.parse(text) : null,
      };
    },
  };
}

/**
 * Install a fetch stub. `routes` is an array of
 * `{ method, path: string | RegExp, reply: (ctx) => body | { status, body, headers } }`.
 * Unmatched requests return 404 and are recorded so a test can assert what was called.
 */
function mockFetch(routes) {
  const calls = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const ctx = { url, path: url.pathname, query: url.searchParams, body, init, method };
    calls.push(ctx);
    const route = routes.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        (r.path instanceof RegExp ? r.path.test(url.pathname) : r.path === url.pathname),
    );
    if (!route) {
      return response(404, { status: "ERROR", messages: [{ text: "no route", key: "error.404" }] });
    }
    const out = await route.reply(ctx);
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      return response(out.status, out.body, out.headers);
    }
    return response(200, out);
  };
  global.fetch = fetchMock;
  return { calls, fetchMock };
}

function response(status, body, headers = {}) {
  const text = body === undefined || body === null ? "" : JSON.stringify(body);
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => lower[String(k).toLowerCase()] ?? null },
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : null),
  };
}

/** Intelipost's answer envelope. */
const okBody = (content) => ({
  status: "OK",
  messages: [],
  content,
  time: "1.0 ms",
  timezone: "America/Sao_Paulo",
  locale: "pt_BR",
});

const errorBody = (text, key = "error") => ({
  status: "ERROR",
  messages: [{ type: "ERROR", text, key }],
  time: "1.0 ms",
});

module.exports = { createFakeServer, mockFetch, verified, STAFF, NOBODY, okBody, errorBody };
