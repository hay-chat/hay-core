/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.tool(...)` registrations and lets tests call a tool with zod
 * validation applied (so schema mistakes fail too), plus a `fetch` stub driven
 * by a small route table. Same shape as the other plugins' harnesses.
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
    tool(name, description, shape, handler) {
      if (tools.has(name)) throw new Error(`duplicate tool ${name}`);
      tools.set(name, { description, shape, handler });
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
      const data = JSON.parse(text);
      return {
        isError: Boolean(res.isError),
        text,
        data: res.isError ? null : data,
        error: res.isError ? data : null,
      };
    },
  };
}

/**
 * Install a fetch stub. `routes` is an array of
 * `{ method, path: string | RegExp, reply: (ctx) => body | { status, body, headers } }`.
 * `ctx` is `{ url, path, query, body, init, method, match }`. Unmatched requests
 * return 404 and are recorded so a test can assert nothing unexpected was called.
 */
function mockFetch(routes) {
  const calls = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace(/^\/3\.0/, "");
    let match = null;
    const route = routes.find((r) => {
      if ((r.method || "GET").toUpperCase() !== method) return false;
      if (r.path instanceof RegExp) {
        match = r.path.exec(path);
        return Boolean(match);
      }
      return r.path === path;
    });
    const ctx = { url, path, query: url.searchParams, body, init, method, match };
    calls.push(ctx);
    if (!route) {
      return response(404, {
        title: "Resource Not Found",
        status: 404,
        detail: `no route for ${method} ${path}`,
      });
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
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : null),
  };
}

/** Non-GET requests as "METHOD /path", to assert which writes ran. */
const writes = (calls) =>
  calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`);

module.exports = { createFakeServer, mockFetch, writes, verified, STAFF, NOBODY };
