/**
 * Test harness: a fake `server` that records `server.tool(...)` registrations and
 * calls a tool with zod validation applied, plus a `fetch` stub driven by a route
 * table. Same shape as plugins/core/airtable/mcp/tests/harness.js.
 */

const { z } = require("zod");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");

const asVerified = (email) => ({
  _meta: {
    [CUSTOMER_META_KEY]: { trust: "verified", source: "webchat_signature", externalId: "ext-1", email, phone: null },
  },
});
const AS_STAFF = { _meta: { [CUSTOMER_META_KEY]: { trust: "staff" } } };
const ANONYMOUS = { _meta: { [CUSTOMER_META_KEY]: { trust: "none" } } };

function createFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, shape, handler) {
      if (tools.has(name)) throw new Error(`duplicate tool ${name}`);
      tools.set(name, { description, shape, handler });
    },
    async call(name, args = {}, extra = AS_STAFF) {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      const res = await t.handler(z.object(t.shape).parse(args), extra);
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
 * Install a fetch stub. `routes`: `{ method?, path: string | RegExp, reply(ctx) }`
 * matched against the decoded path; `reply` returns a body, `{ status, body }`,
 * or throws (network failure). Unmatched requests answer 404.
 */
function mockFetch(routes) {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const path = decodeURIComponent(url.pathname);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const ctx = { url, path, query: url.searchParams, body, init, method };
    calls.push(ctx);
    const route = routes.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        (r.path instanceof RegExp ? r.path.test(path) : r.path === path),
    );
    if (!route) return response(404, { error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } });
    const out = await route.reply(ctx);
    if (out && typeof out === "object" && "status" in out && "body" in out) return response(out.status, out.body);
    return response(200, out);
  };
  return { calls };
}

function response(status, body) {
  const text = body === undefined || body === null ? "" : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => text };
}

module.exports = { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS };
