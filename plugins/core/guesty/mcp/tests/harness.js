/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.registerTool(...)` registrations and lets tests call a tool with zod
 * validation applied, plus a `fetch` stub driven by a small route table.
 */

const { z } = require("zod");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");

/** The MCP `extra` core sends for a conversation verified as this email. */
const asVerified = (email, more = {}) => ({
  _meta: {
    [CUSTOMER_META_KEY]: {
      trust: "verified",
      source: "webchat_signature",
      externalId: "ext-1",
      email,
      phone: null,
      ...more,
    },
  },
});
/** The dashboard playground / a simulation: the org's own team is typing. */
const AS_STAFF = { _meta: { [CUSTOMER_META_KEY]: { trust: "staff" } } };
/** An anonymous visitor. */
const ANONYMOUS = { _meta: { [CUSTOMER_META_KEY]: { trust: "none" } } };

function createFakeServer() {
  const tools = new Map();
  return {
    tools,
    registerTool(name, config, handler) {
      if (tools.has(name)) throw new Error(`duplicate tool ${name}`);
      tools.set(name, { config, handler });
    },
    async call(name, args = {}, extra = ANONYMOUS) {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      const parsed = z.object(t.config.inputSchema).parse(args);
      const res = await t.handler(parsed, extra);
      const text = res.content[0].text;
      const data = JSON.parse(text);
      return { isError: Boolean(res.isError), text, data, error: res.isError ? data : null };
    },
  };
}

/**
 * Install a fetch stub. `routes` is an array of
 * `{ method, path: string | RegExp, reply: (ctx) => body | { status, body } }`.
 * `ctx` is `{ url, path, query, body, form, headers, method }`. Unmatched
 * requests return 404 and are recorded.
 */
function mockFetch(routes) {
  const calls = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const isForm = String(init.headers?.["Content-Type"] || "").includes("urlencoded");
    const body = init.body && !isForm ? JSON.parse(init.body) : undefined;
    const form = isForm ? Object.fromEntries(new URLSearchParams(init.body)) : undefined;
    const ctx = {
      url,
      path: url.pathname,
      query: url.searchParams,
      body,
      form,
      headers: init.headers || {},
      method,
    };
    calls.push(ctx);
    const route = routes.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        (r.path instanceof RegExp ? r.path.test(url.pathname) : r.path === url.pathname),
    );
    if (!route) return response(404, { message: `no route for ${method} ${url.pathname}` });
    const out = await route.reply(ctx);
    if (out instanceof Error) throw out;
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      return response(out.status, out.body);
    }
    return response(200, out);
  };
  global.fetch = fetchMock;
  return { calls, fetchMock };
}

function response(status, body) {
  const text = body === undefined || body === null ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : null),
  };
}

module.exports = { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS };
