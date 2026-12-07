/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.tool(...)` registrations and calls a tool with zod validation applied,
 * plus a `fetch` stub for Omie's single-URL-per-service JSON API, routed by
 * service path and `call`. Resets the client's cache and limits between tests.
 */

const { z } = require("zod");
const { resetClientState } = require("../lib/client");
const { resetDomainState } = require("../lib/omie");

const STAFF = { trust: "staff" };

function createFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, shape, handler) {
      if (tools.has(name)) throw new Error(`duplicate tool ${name}`);
      tools.set(name, { description, shape, handler });
    },
    /** `customer`: the identity core sends with the call. Defaults to staff (the playground). */
    async call(name, args = {}, customer = STAFF) {
      const t = tools.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      const parsed = z.object(t.shape).parse(args);
      const res = await t.handler(parsed, { _meta: { "chat.hay/customer": customer } });
      const text = res.content[0].text;
      return { isError: Boolean(res.isError), text, data: res.isError ? null : JSON.parse(text) };
    },
  };
}

/**
 * Install a fetch stub. `routes`: `{ service: "geral/clientes", call: "ListarClientes",
 * reply: (ctx) => body | { status, body, headers } }`, where ctx is `{ param, body, url }`.
 * Unmatched calls answer like Omie's "no records" fault.
 */
function mockFetch(routes) {
  const calls = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(init.body) : {};
    const service = url.pathname.replace(/^\/api\/v1\//, "").replace(/\/$/, "");
    const ctx = { url, service, call: body.call, param: body.param?.[0] ?? {}, body, init };
    calls.push(ctx);
    const route = routes.find((r) => r.service === service && r.call === body.call);
    if (!route) return response(500, noRecords());
    const out = await route.reply(ctx);
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      return response(out.status, out.body, out.headers);
    }
    return response(200, out);
  };
  global.fetch = fetchMock;
  return { calls };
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

const fault = (message, code = "SOAP-ENV:Client-100") => ({
  faultstring: `ERROR: ${message}`,
  faultcode: code,
});
const noRecords = () => fault("Não existem registros para a página [1]!", "SOAP-ENV:Client-5113");

function verified({ email = null, phone = null } = {}) {
  return { trust: "verified", source: "webchat_signature", externalId: "ext-1", email, phone };
}

const NOBODY = { trust: "none" };

/** Fresh credentials and empty caches for each test. */
function resetOmie() {
  process.env.OMIE_APP_KEY = "key";
  process.env.OMIE_APP_SECRET = "secret";
  resetClientState();
  resetDomainState();
}

/** "ListarClientes geral/clientes {param}" lines, for asserting request order. */
const requests = (calls) => calls.map((c) => `${c.service} ${c.call}`);

module.exports = {
  createFakeServer,
  mockFetch,
  fault,
  noRecords,
  verified,
  resetOmie,
  requests,
  STAFF,
  NOBODY,
};
