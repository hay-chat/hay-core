/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.tool(...)` registrations and calls a tool with zod validation applied
 * (so schema mistakes fail too), plus a `fetch` stub driven by a route table.
 */

const { z } = require("zod");

const STAFF = { trust: "staff" };
const NOBODY = { trust: "none" };

process.env.VTEX_BASE_URL = "https://mystore.vtexcommercestable.com.br";
process.env.VTEX_APP_KEY = "vtexappkey-mystore-TEST";
process.env.VTEX_APP_TOKEN = "token-test";

function createFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, shape, handler) {
      if (tools.has(name)) throw new Error(`duplicate tool ${name}`);
      tools.set(name, { description, shape, handler });
    },
    /** `customer`: the identity core sends with the call (defaults to staff). */
    async call(name, args = {}, customer = STAFF) {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      const parsed = z.object(t.shape).parse(args);
      const res = await t.handler(parsed, { _meta: { "chat.hay/customer": customer } });
      const text = res.content[0].text;
      const data = JSON.parse(text);
      return { isError: Boolean(res.isError), text, data, error: res.isError ? data : null };
    },
  };
}

/**
 * Install a fetch stub. `routes` is an array of
 * `{ method, path: string | RegExp, reply: (ctx) => body | { status, body, headers } }`.
 * Unmatched requests answer 404 and are recorded.
 */
function mockFetch(routes) {
  const calls = [];
  global.fetch = async (input, init = {}) => {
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
    if (!route)
      return response(404, { error: { message: `no route for ${method} ${url.pathname}` } });
    const out = await route.reply(ctx);
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      return response(out.status, out.body, out.headers);
    }
    return response(200, out);
  };
  return { calls };
}

function response(status, body, headers = {}) {
  const text = body === undefined || body === null ? "" : JSON.stringify(body);
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    text: async () => text,
  };
}

/** A customer core verified for the conversation. */
function verified({ email = null, phone = null } = {}) {
  return { trust: "verified", source: "webchat_signature", externalId: "ext-1", email, phone };
}

/** Register every tool module on a fresh fake server. */
function serverWithAllTools() {
  const server = createFakeServer();
  require("../tools/customers").registerCustomerTools(server);
  require("../tools/orders").registerOrderTools(server);
  require("../tools/products").registerProductTools(server);
  return server;
}

module.exports = { createFakeServer, serverWithAllTools, mockFetch, verified, STAFF, NOBODY };
