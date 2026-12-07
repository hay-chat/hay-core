/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.registerTool(...)` registrations and lets tests call a tool with zod
 * validation applied (so schema mistakes fail too), plus a `fetch` stub
 * driven by a small route table that also answers PayPal's token endpoint.
 */

const { z } = require("zod");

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
     * @param {string} name
     * @param {object} [args]
     * @param {object} [customer] - what core sends as `_meta["chat.hay/customer"]`
     *   (e.g. `{ trust: "verified", email }` or `{ trust: "staff" }`); none by default.
     */
    async call(name, args = {}, customer) {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      const parsed = z.object(t.shape).parse(args);
      const extra = customer ? { _meta: { "chat.hay/customer": customer } } : {};
      const res = await t.handler(parsed, extra);
      const text = res.content[0].text;
      return {
        isError: Boolean(res.isError),
        text,
        data: res.isError ? null : JSON.parse(text),
        // Failed calls carry the shared `{ code, retryable, message, details? }` payload.
        error: res.isError ? JSON.parse(text) : null,
      };
    },
  };
}

const TOKEN_ROUTE = {
  method: "POST",
  path: "/v1/oauth2/token",
  reply: () => ({ access_token: "A21AA-test-token", token_type: "Bearer", expires_in: 32400 }),
};

/**
 * Install a fetch stub. `routes` is an array of
 * `{ method, path: string | RegExp, reply: (ctx) => body | { status, body, headers } }`.
 * `ctx` is `{ url, path, query, body, init, method }`. The token endpoint is
 * answered unless a route overrides it. Unmatched requests return 404 and are
 * recorded so a test can assert nothing unexpected was called.
 */
function mockFetch(routes) {
  const calls = [];
  const all = [...routes, TOKEN_ROUTE];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    let body;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const ctx = { url, path: url.pathname, query: url.searchParams, body, init, method };
    calls.push(ctx);
    const route = all.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        (r.path instanceof RegExp ? r.path.test(url.pathname) : r.path === url.pathname),
    );
    if (!route) {
      return response(404, { name: "RESOURCE_NOT_FOUND", message: `no route for ${method} ${url.pathname}` });
    }
    const out = await route.reply(ctx);
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      return response(out.status, out.body, out.headers);
    }
    return response(200, out);
  };
  global.fetch = fetchMock;
  /** Calls other than the token exchange. */
  const apiCalls = () => calls.filter((c) => c.path !== "/v1/oauth2/token");
  return { calls, apiCalls, fetchMock };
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

module.exports = { createFakeServer, mockFetch };
