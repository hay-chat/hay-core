/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.tool(...)` registrations and lets tests call a tool with zod
 * validation applied (so schema mistakes fail too), plus a `fetch` stub
 * driven by a small route table.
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
/** An anonymous visitor: core sends trust "none". */
const ANONYMOUS = { _meta: { [CUSTOMER_META_KEY]: { trust: "none" } } };
/** Tests act as the fixture contact, Ana, unless they say otherwise. */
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
      const text = res.content[0].text;
      return {
        isError: Boolean(res.isError),
        text,
        data: res.isError ? null : JSON.parse(text),
      };
    },
  };
}

/**
 * Install a fetch stub. `routes` is an array of
 * `{ method, path: string | RegExp, host?, reply: (ctx) => body | { status, body, headers? } }`.
 * `path` is relative to /v3 on api.brevo.com, URL-decoded (so a contact path reads
 * "/contacts/ana@example.com"); set `host` for any other host. `ctx` is `{ url, path, query, body, init }`; a form body is
 * read into an object. Unmatched requests return 404 and
 * are recorded so a test can assert nothing unexpected was called.
 */
function mockFetch(routes) {
  const calls = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    let body;
    try {
      body = init.body ? JSON.parse(init.body) : undefined;
    } catch {
      body = Object.fromEntries(new URLSearchParams(String(init.body)));
    }
    const ctx = {
      url,
      path: decodeURIComponent(url.pathname.replace(/^\/v3/, "")),
      query: url.searchParams,
      body,
      init,
      method,
    };
    calls.push(ctx);
    const route = routes.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        (r.host
          ? r.host === url.host
          : url.host === "api.brevo.com" && url.pathname.startsWith("/v3")) &&
        (r.path instanceof RegExp ? r.path.test(ctx.path) : r.path === ctx.path),
    );
    if (!route) {
      return response(404, { message: `no route for ${method} ${url.host}${url.pathname}` });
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
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : null),
  };
}

module.exports = { createFakeServer, mockFetch, asVerified, AS_STAFF, AS_ANA, ANONYMOUS };
