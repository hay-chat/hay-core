/**
 * Test harness: a fake MCP `server` that records `server.tool(...)` and calls
 * a tool with zod validation applied, a `fetch` stub driven by a route table,
 * and the identities core sends in `_meta`.
 */

const { z } = require("zod");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");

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
const AS_STAFF = { _meta: { [CUSTOMER_META_KEY]: { trust: "staff" } } };
const ANONYMOUS = { _meta: { [CUSTOMER_META_KEY]: { trust: "none" } } };
const AS_ANA = asVerified("ana@example.com");

function createFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, shape, handler) {
      if (tools.has(name)) throw new Error(`duplicate tool ${name}`);
      tools.set(name, { description, shape, handler });
    },
    async call(name, args = {}, extra = AS_ANA) {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      const parsed = z.object(t.shape).parse(args);
      const res = await t.handler(parsed, extra);
      const data = JSON.parse(res.content[0].text);
      return { isError: Boolean(res.isError), data };
    },
  };
}

/**
 * Install a fetch stub. `routes`: `{ method, path: string | RegExp, reply(ctx) }`
 * where reply returns a body or `{ status, body, headers? }`. `ctx` has
 * `{ url, path, query, body, method, init }`. Unmatched requests answer 404.
 */
function mockFetch(routes) {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const ctx = {
      url,
      path: decodeURIComponent(url.pathname),
      query: url.searchParams,
      body,
      method,
      init,
    };
    calls.push(ctx);
    const route = routes.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        (r.path instanceof RegExp ? r.path.test(ctx.path) : r.path === ctx.path),
    );
    if (!route)
      return response(404, {
        error: { code: 404, message: "Not Found", errors: [{ reason: "notFound" }] },
      });
    const out = await route.reply(ctx);
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      return response(out.status, out.body, out.headers);
    }
    return response(200, out);
  };
  return calls;
}

function response(status, body, headers = {}) {
  const text = body === undefined || body === null ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => text,
  };
}

/** A Google error body. */
const googleError = (status, reason, message = reason) => ({
  status,
  body: { error: { code: status, message, errors: [{ domain: "global", reason, message }] } },
});

module.exports = {
  createFakeServer,
  mockFetch,
  googleError,
  asVerified,
  AS_STAFF,
  AS_ANA,
  ANONYMOUS,
};
