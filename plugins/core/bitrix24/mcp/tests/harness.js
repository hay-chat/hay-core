/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.tool(...)` registrations and lets tests call a tool with zod
 * validation applied, plus a `fetch` stub for the Bitrix24 REST API driven by
 * a table of `{ method: "crm.contact.get", reply }` routes.
 */

const { z } = require("zod");
const { setBackoffForTests } = require("../lib/client");

const WEBHOOK = "https://acme.bitrix24.com.br/rest/7/s3cr3tc0de99";
const SECRET = "s3cr3tc0de99";
process.env.BITRIX24_WEBHOOK_URL = WEBHOOK;
setBackoffForTests(1);

const STAFF = { trust: "staff" };
const NOBODY = { trust: "none" };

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
      return { isError: Boolean(res.isError), text, data: JSON.parse(text) };
    },
  };
}

/**
 * Install a fetch stub. `routes`: `[{ method, match?, reply }]` where `method`
 * is the Bitrix24 method name, `match(body)` optionally narrows the route, and
 * `reply(body)` returns a body (wrapped as `{ result }` unless it already has
 * `result` or `error`) or `{ status, body }`. Unmatched calls get a 400 Bitrix24
 * "method not stubbed" error and are recorded.
 */
function mockFetch(routes) {
  const calls = [];
  global.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = url.split("/").pop();
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ url, method, body });
    const route = routes.find((r) => r.method === method && (!r.match || r.match(body)));
    if (!route) return response(400, { error: "TEST", error_description: `no stub for ${method}` });
    const out = await route.reply(body);
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      return response(out.status, out.body);
    }
    const wrapped =
      out && typeof out === "object" && !Array.isArray(out) && ("result" in out || "error" in out)
        ? out
        : { result: out };
    return response(200, wrapped);
  };
  return { calls, methods: () => calls.map((c) => c.method) };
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

function verified({ email = null, phone = null } = {}) {
  return { trust: "verified", source: "webchat_signature", externalId: "ext-1", email, phone };
}

/** Classic multifield list. */
const mf = (...values) => values.map((VALUE, i) => ({ ID: String(100 + i), VALUE, VALUE_TYPE: "WORK" }));

const ANA = {
  ID: "11",
  NAME: "Ana",
  LAST_NAME: "Souza",
  POST: "Buyer",
  EMAIL: mf("ana@example.com"),
  PHONE: mf("+55 11 98765-4321"),
  DATE_CREATE: "2026-01-02T10:00:00+03:00",
};

const STAGES = [
  { STATUS_ID: "NEW", NAME: "New", EXTRA: { SEMANTICS: "process" } },
  { STATUS_ID: "PREPARATION", NAME: "Proposal sent", EXTRA: { SEMANTICS: "process" } },
  { STATUS_ID: "EXECUTING", NAME: "Negotiation", EXTRA: { SEMANTICS: "process" } },
  { STATUS_ID: "WON", NAME: "Deal won", EXTRA: { SEMANTICS: "success" } },
  { STATUS_ID: "LOSE", NAME: "Deal lost", EXTRA: { SEMANTICS: "failure" } },
];

const DEAL = {
  id: 501,
  title: "Office chairs",
  stageId: "NEW",
  categoryId: 0,
  stageSemanticId: "P",
  closed: "N",
  opportunity: 1500,
  currencyId: "BRL",
  contactId: 11,
  contactIds: [11],
  createdTime: "2026-11-01T10:00:00+03:00",
};

module.exports = {
  WEBHOOK,
  SECRET,
  STAFF,
  NOBODY,
  ANA,
  STAGES,
  DEAL,
  mf,
  createFakeServer,
  mockFetch,
  response,
  verified,
};
