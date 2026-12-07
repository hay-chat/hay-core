/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.tool(...)` registrations and lets tests call a tool with zod
 * validation applied (so schema mistakes fail too), plus a `fetch` stub
 * driven by a small route table. Same shape as the Freshdesk plugin's harness.
 */

const { z } = require("zod");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");
const { timing } = require("../lib/client");

const TOKEN = "secret-token-123";
process.env.MOVIDESK_TOKEN = TOKEN;
process.env.MOVIDESK_AGENT_ID = "agent-9";
timing.backoffMs = 0;

/** The MCP `extra` core sends for a conversation verified as this email/phone. */
const asVerified = (email, phone = null) => ({
  _meta: {
    [CUSTOMER_META_KEY]: {
      trust: "verified",
      source: "webchat_signature",
      externalId: "ext-1",
      email,
      phone,
    },
  },
});
/** The dashboard playground / a simulation: the org's own team is typing. */
const AS_STAFF = { _meta: { [CUSTOMER_META_KEY]: { trust: "staff" } } };
/** An anonymous visitor: core sends trust "none". */
const ANONYMOUS = { _meta: { [CUSTOMER_META_KEY]: { trust: "none" } } };
/** Tests act as the fixture customer, Ana, unless they say otherwise. */
const AS_ANA = asVerified("ana@example.com", "+55 11 91234-5678");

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
      const json = JSON.parse(text);
      return {
        isError: Boolean(res.isError),
        text,
        data: res.isError ? null : json,
        error: res.isError ? json : null,
      };
    },
  };
}

/**
 * Install a fetch stub. `routes` is an array of
 * `{ method, path, match?: (ctx) => boolean, reply: (ctx) => body | { status, body, headers } }`.
 * Paths are relative to /public/v1. Unmatched requests return 404 and are
 * recorded so a test can assert nothing unexpected was called.
 */
function mockFetch(routes) {
  const calls = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace(/^\/public\/v1/, "");
    const ctx = { url, path, query: url.searchParams, body, init, method };
    calls.push(ctx);
    const route = routes.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        r.path === path &&
        (!r.match || r.match(ctx)),
    );
    if (!route) return response(404, `no route for ${method} ${path}`);
    const out = await route.reply(ctx);
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      return response(out.status, out.body, out.headers);
    }
    return response(200, out);
  };
  global.fetch = fetchMock;
  return { calls, fetchMock, writes: () => calls.filter((c) => c.method !== "GET") };
}

function response(status, body, headers = {}) {
  const text =
    body === undefined || body === null
      ? ""
      : typeof body === "string"
        ? body
        : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => text,
  };
}

// ─────────────────────────────── fixtures ───────────────────────────────

const ANA = {
  id: "501",
  businessName: "Ana Souza",
  personType: 1,
  profileType: 2,
  isActive: true,
  emails: [{ emailType: "Profissional", email: "ana@example.com", isDefault: true }],
  contacts: [{ contactType: "Telefone celular", contact: "+55 11 91234-5678", isDefault: true }],
  relationships: [{ id: "77", name: "Acme Ltda" }],
};

const TICKET = {
  id: 42,
  protocol: "20261130-42",
  type: 2,
  subject: "Caneca chegou quebrada",
  status: "Em atendimento",
  baseStatus: "InAttendance",
  category: "Problema",
  urgency: "Média",
  owner: { id: "agent-3", businessName: "Maria", email: "maria@acme.test" },
  ownerTeam: "Financeiro",
  tags: ["vip"],
  createdDate: "2026-11-30T10:00:00",
  lastUpdate: "2026-12-01T10:00:00",
  clients: [
    { id: "501", businessName: "Ana Souza", email: "ana@example.com", phone: null, personType: 1 },
  ],
  actions: [
    {
      id: 1,
      type: 2,
      description: "Minha caneca chegou quebrada.",
      createdBy: { id: "501" },
      createdDate: "2026-11-30T10:00:00",
      isDeleted: false,
    },
    {
      id: 2,
      type: 1,
      description: "VIP, reembolso aprovado",
      createdBy: { id: "agent-3", email: "maria@acme.test" },
      createdDate: "2026-11-30T11:00:00",
      isDeleted: false,
    },
    {
      id: 3,
      type: 2,
      description: "Estamos verificando.",
      createdBy: { id: "agent-3", email: "maria@acme.test" },
      createdDate: "2026-11-30T12:00:00",
      isDeleted: false,
    },
    {
      id: 4,
      type: 2,
      description: "apagada",
      createdBy: { id: "agent-3" },
      createdDate: "2026-11-30T13:00:00",
      isDeleted: true,
    },
  ],
};

module.exports = {
  TOKEN,
  createFakeServer,
  mockFetch,
  response,
  asVerified,
  AS_STAFF,
  AS_ANA,
  ANONYMOUS,
  ANA,
  TICKET,
};
