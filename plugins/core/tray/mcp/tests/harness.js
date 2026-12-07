/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.registerTool(...)` registrations and lets tests call a tool with zod
 * validation applied (so schema mistakes fail too), plus a `fetch` stub
 * driven by a small route table.
 */

const { z } = require("zod");

const STAFF = { trust: "staff" };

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
        // Failed calls carry the shared `{ code, retryable, message, details? }` payload.
        error: res.isError ? JSON.parse(text) : null,
      };
    },
  };
}

/**
 * Install a fetch stub. `routes` is an array of
 * `{ method, path: string | RegExp, reply: (ctx) => body | { status, body } }`.
 * `ctx` is `{ url, path, query, body, init }`. Unmatched requests return 404 and
 * are recorded so a test can assert nothing unexpected was called.
 */
function mockFetch(routes) {
  const calls = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? parseFormBody(init.body) : undefined;
    const ctx = { url, path: url.pathname, query: url.searchParams, body, init, method };
    calls.push(ctx);
    const route = routes.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        (r.path instanceof RegExp ? r.path.test(url.pathname) : r.path === url.pathname),
    );
    if (!route) {
      return response(404, { message: `no route for ${method} ${url.pathname}` });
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

/** `["Order"]["status_id"]=2&…` (Tray's form encoding) back into `{ Order: { status_id: "2" } }`. */
function parseFormBody(raw) {
  const out = {};
  for (const pair of String(raw).split("&")) {
    const eq = pair.indexOf("=");
    const keys = [...pair.slice(0, eq).matchAll(/\["([^"]+)"\]/g)].map((m) => m[1]);
    if (!keys.length) throw new Error(`not a Tray form body: ${raw}`);
    let node = out;
    for (const key of keys.slice(0, -1)) node = node[key] ??= {};
    node[keys.at(-1)] = decodeURIComponent(pair.slice(eq + 1));
  }
  return out;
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

/** A customer core verified for the conversation (signed webchat, or a channel sender). */
function verified({ email = null, phone = null } = {}) {
  return { trust: "verified", source: "webchat_signature", externalId: "ext-1", email, phone };
}

const NOBODY = { trust: "none" };

module.exports = { createFakeServer, mockFetch, verified, STAFF, NOBODY };
