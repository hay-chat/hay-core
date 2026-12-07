/**
 * Test harness for the MCP tool modules: a fake `server` that records
 * `server.tool(...)` registrations and lets tests call a tool with zod
 * validation applied (so schema mistakes fail too), plus a `fetch` stub
 * driven by a small route table. Copied from the spacebring plugin's harness.
 */

const { z } = require("zod");
const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");
const { timing } = require("../lib/client");

process.env.FRESHDESK_SUBDOMAIN = "acme";
process.env.FRESHDESK_API_KEY = "test-key";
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
 * `{ method, path: string | RegExp, reply: (ctx) => body | { status, body, headers } }`.
 * Paths are relative to /api/v2. Unmatched requests return 404 and are
 * recorded so a test can assert nothing unexpected was called.
 */
function mockFetch(routes) {
  const calls = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = (init.method || "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace(/^\/api\/v2/, "");
    const ctx = { url, path, query: url.searchParams, body, init, method };
    calls.push(ctx);
    const route = routes.find(
      (r) =>
        (r.method || "GET").toUpperCase() === method &&
        (r.path instanceof RegExp ? r.path.test(path) : r.path === path),
    );
    if (!route) return response(404, { description: `no route for ${method} ${path}` });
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
  const text = body === undefined || body === null ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => text,
    json: async () => (text ? JSON.parse(text) : null),
  };
}

// ─────────────────────────────── fixtures ───────────────────────────────

const ANA = {
  id: 501,
  name: "Ana Souza",
  email: "ana@example.com",
  phone: "+55 11 91234-5678",
  mobile: null,
  company_id: null,
  active: true,
  other_emails: [],
  tags: [],
  created_at: "2026-01-02T10:00:00Z",
};

const TICKET = {
  id: 42,
  subject: "Mug arrived broken",
  status: 2,
  priority: 2,
  type: "Problem",
  tags: ["damaged"],
  responder_id: null,
  group_id: 7,
  requester_id: 501,
  created_at: "2026-11-30T10:00:00Z",
  updated_at: "2026-12-01T10:00:00Z",
  due_by: "2026-12-03T10:00:00Z",
  description_text: "My mug arrived broken.",
  requester: { id: 501, name: "Ana Souza", email: "ana@example.com", phone: null, mobile: null },
};

module.exports = {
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
