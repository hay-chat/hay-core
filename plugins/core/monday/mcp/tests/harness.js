/**
 * Test harness: a fake `server` that records `server.tool(...)` registrations
 * and calls a tool with zod validation applied, plus a `fetch` stub for the
 * monday.com GraphQL endpoint that routes on the operation name.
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
 * Install a fetch stub. `ops[operationName](variables, ctx)` returns `data`, or
 * `{ status?, body, headers? }` for a raw answer, or throws (network failure).
 * Unknown operations answer a GraphQL error.
 */
function mockFetch(ops) {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const url = String(input);
    const payload = JSON.parse(init.body);
    const op = (payload.query.match(/^\s*(?:query|mutation)\s+(\w+)/) || [])[1];
    const ctx = { url, op, query: payload.query, variables: payload.variables, headers: init.headers, init };
    calls.push(ctx);
    const handler = ops[op];
    if (!handler) return response(200, { errors: [{ message: `unexpected operation ${op}` }] });
    const out = await handler(payload.variables, ctx);
    if (out && typeof out === "object" && "body" in out) {
      return response(out.status || 200, out.body, out.headers);
    }
    return response(200, { data: out });
  };
  return { calls };
}

function response(status, body, headers = {}) {
  const text = body === undefined || body === null ? "" : JSON.stringify(body);
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    text: async () => text,
  };
}

module.exports = { createFakeServer, mockFetch, asVerified, AS_STAFF, ANONYMOUS };
