/**
 * The plugin's own customer lookups, against a stubbed Stripe API: a verified
 * customer sees only records of the Stripe customers with their verified
 * email, and nothing in the arguments can name another customer.
 */
import { createRequire } from "node:module";
import { describe, it, expect, vi } from "vitest";
import { createStripeClient } from "../disputes.js";
import {
  CUSTOMER_LOOKUP_TOOL_RISK,
  CUSTOMER_LOOKUP_TOOLS,
  createCustomerLookupServer,
} from "../customer-lookups.js";
import plugin from "../index.js";

const { normalizeToolRiskSpec } = createRequire(import.meta.url)("@hay/plugin-sdk/tool-risk");

type Row = Record<string, unknown>;

const CUSTOMERS: Row[] = [
  { id: "cus_ana1", email: "ana@example.com", name: "Ana A" },
  { id: "cus_ana2", email: "ana@example.com", name: "Ana A" },
  { id: "cus_bob", email: "bob@example.com", name: "Bob B" },
  { id: "cus_gone", email: "ana@example.com", deleted: true },
];

const card = (brand: string, last4: string) => ({
  type: "card",
  card: { brand, last4, fingerprint: "fp_secret" },
});

const CHARGES: Row[] = [
  {
    id: "ch_ana1",
    customer: "cus_ana1",
    amount: 4900,
    currency: "usd",
    status: "succeeded",
    created: 1_790_000_300,
    description: "Pro plan",
    refunded: false,
    amount_refunded: 0,
    payment_intent: "pi_ana1",
    payment_method_details: card("visa", "4242"),
    billing_details: { email: "ana@example.com", address: { line1: "1 Ana Street" } },
    receipt_url: "https://pay.stripe.com/receipts/ana",
  },
  {
    id: "ch_ana2",
    customer: "cus_ana2",
    amount: 500,
    currency: "jpy",
    status: "failed",
    created: 1_790_000_200,
    description: "Add-on",
    refunded: false,
    amount_refunded: 0,
    payment_method_details: card("mastercard", "4444"),
  },
  {
    id: "ch_bob",
    customer: "cus_bob",
    amount: 99900,
    currency: "usd",
    status: "succeeded",
    created: 1_790_000_400,
    description: "Bob's enterprise plan",
    payment_method_details: card("amex", "0005"),
  },
];

const SUBSCRIPTIONS: Row[] = [
  {
    id: "sub_ana",
    customer: "cus_ana1",
    status: "active",
    created: 1_780_000_000,
    current_period_end: 1_792_000_000,
    cancel_at_period_end: false,
    canceled_at: null,
    items: {
      data: [
        {
          quantity: 1,
          price: {
            nickname: "Pro monthly",
            unit_amount: 4900,
            currency: "usd",
            recurring: { interval: "month" },
          },
        },
      ],
    },
  },
  { id: "sub_bob", customer: "cus_bob", status: "past_due", created: 1_780_000_001 },
];

const INVOICES: Row[] = [
  {
    id: "in_ana",
    customer: "cus_ana2",
    number: "ANA-0001",
    status: "paid",
    amount_due: 4900,
    amount_paid: 4900,
    currency: "usd",
    created: 1_790_000_100,
    due_date: null,
    description: "Pro plan, June",
    customer_email: "ana@example.com",
    hosted_invoice_url: "https://invoice.stripe.com/i/ana",
  },
  { id: "in_bob", customer: "cus_bob", number: "BOB-0001", status: "open", amount_due: 99900 },
];

/** Stripe stand-in. A list call with no filter returns every row, as Stripe would. */
function stubStripe(overrides: { customers?: Row[] } = {}) {
  const urls: URL[] = [];
  const lists: Record<string, [Row[], string]> = {
    "/v1/customers": [overrides.customers ?? CUSTOMERS, "email"],
    "/v1/charges": [CHARGES, "customer"],
    "/v1/subscriptions": [SUBSCRIPTIONS, "customer"],
    "/v1/invoices": [INVOICES, "customer"],
  };
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(url);
    const list = lists[url.pathname];
    if (!list || (init?.method ?? "GET") !== "GET") {
      return new Response(JSON.stringify({ error: { message: "No such route" } }), { status: 404 });
    }
    const [rows, key] = list;
    const wanted = url.searchParams.get(key);
    const data = wanted === null ? rows : rows.filter((row) => row[key] === wanted);
    return new Response(JSON.stringify({ data, has_more: false }), { status: 200 });
  });
  const client = createStripeClient("sk_test_mock", fetchImpl as unknown as typeof fetch);
  return { server: createCustomerLookupServer(client), urls };
}

const meta = (customer: unknown) => ({ "chat.hay/customer": customer });
const ANA = meta({
  trust: "verified",
  source: "webchat_signature",
  externalId: "u1",
  email: "ana@example.com",
  phone: null,
});

function read(result: { isError?: boolean; content: Array<{ text: string }> }) {
  return { isError: result.isError === true, body: JSON.parse(result.content[0].text) };
}

const TOOLS = CUSTOMER_LOOKUP_TOOLS.map((tool) => tool.name);
const [PAYMENTS, SUBS, INVS] = TOOLS;

describe("Stripe customer lookups", () => {
  it("declares every tool a customer-data read and takes no customer identifier", () => {
    const risk = normalizeToolRiskSpec(CUSTOMER_LOOKUP_TOOL_RISK);
    expect(risk.read).toEqual(TOOLS);
    expect(risk.customerData).toEqual(TOOLS);
    for (const tool of CUSTOMER_LOOKUP_TOOLS) {
      expect(Object.keys(tool.input_schema.properties)).toEqual(["limit"]);
      expect(tool.input_schema.additionalProperties).toBe(false);
    }
  });

  it("returns the verified customer's payments from every Stripe customer with their email", async () => {
    const { server, urls } = stubStripe();
    const { isError, body } = read(await server.callTool(PAYMENTS, {}, ANA));

    expect(isError).toBe(false);
    expect(body.payments).toEqual([
      {
        id: "ch_ana1",
        paymentIntent: "pi_ana1",
        amount: "49.00",
        currency: "usd",
        status: "succeeded",
        created: new Date(1_790_000_300_000).toISOString(),
        description: "Pro plan",
        refunded: false,
        amountRefunded: "0.00",
        card: { brand: "visa", last4: "4242" },
      },
      expect.objectContaining({ id: "ch_ana2", amount: "500", status: "failed" }),
    ]);
    expect(urls.every((url) => url.protocol === "https:" && url.host === "api.stripe.com")).toBe(
      true,
    );
  });

  it("returns only their subscriptions and invoices", async () => {
    const { server } = stubStripe();
    const subs = read(await server.callTool(SUBS, {}, ANA)).body;
    expect(subs.subscriptions).toEqual([
      expect.objectContaining({
        id: "sub_ana",
        status: "active",
        cancelAtPeriodEnd: false,
        items: [
          {
            description: "Pro monthly",
            amount: "49.00",
            currency: "usd",
            interval: "month",
            quantity: 1,
          },
        ],
      }),
    ]);
    const invoices = read(await server.callTool(INVS, {}, ANA)).body;
    expect(invoices.invoices).toEqual([
      expect.objectContaining({
        id: "in_ana",
        number: "ANA-0001",
        status: "paid",
        amountPaid: "49.00",
      }),
    ]);
  });

  it.each(TOOLS)(
    "%s shows nothing of another customer, whatever the arguments say",
    async (tool) => {
      const { server, urls } = stubStripe();
      const result = await server.callTool(
        tool,
        { customer: "cus_bob", customer_id: "cus_bob", email: "bob@example.com", limit: 25 },
        ANA,
      );
      const text = JSON.stringify(result).toLowerCase();

      expect(text).not.toContain("bob");
      expect(text).not.toContain("999");
      expect(text).not.toContain("0005");
      // Nor contact details, card fingerprints or links to hosted pages of their own.
      expect(text).not.toContain("example.com");
      expect(text).not.toContain("street");
      expect(text).not.toContain("fp_secret");
      expect(text).not.toContain("https://");
      expect(urls.map(String).join(" ").toLowerCase()).not.toContain("bob");
    },
  );

  it("skips a Stripe customer whose email is not the verified one", async () => {
    // Stand-in that ignores the email filter: the answer must not widen.
    const server = createCustomerLookupServer({
      request: async (_method, path, params = []) => {
        if (path === "/v1/customers") return { data: CUSTOMERS, has_more: false };
        const customer = new Map(params).get("customer");
        return { data: CHARGES.filter((row) => row.customer === customer) };
      },
      uploadFile: async () => ({}),
    });
    const { body } = read(await server.callTool(PAYMENTS, {}, ANA));
    expect(body.payments.map((payment: { id: string }) => payment.id)).toEqual([
      "ch_ana1",
      "ch_ana2",
    ]);
  });

  it("also finds a Stripe customer stored under the lower-case form of the email", async () => {
    const { server, urls } = stubStripe();
    const shouting = meta({ trust: "verified", source: "channel", email: "ANA@Example.com" });
    const { body } = read(await server.callTool(INVS, {}, shouting));
    expect(body.invoices.map((invoice: { id: string }) => invoice.id)).toEqual(["in_ana"]);
    expect(urls.filter((url) => url.pathname === "/v1/customers")).toHaveLength(2);
  });

  it("says so when no Stripe customer has the verified email", async () => {
    const { server } = stubStripe();
    const carla = meta({ trust: "verified", source: "channel", email: "carla@example.com" });
    const { isError, body } = read(await server.callTool(PAYMENTS, {}, carla));
    expect(isError).toBe(false);
    expect(body.payments).toEqual([]);
    expect(body.note).toMatch(/no stripe customer/i);
  });

  it.each([
    ["an unverified visitor", meta({ trust: "none" })],
    ["a call with no identity", undefined],
    ["a malformed identity", meta("verified")],
    [
      "a verified customer with no email",
      meta({ trust: "verified", source: "channel", phone: "+15550100" }),
    ],
    ["staff, who have no customer of their own", meta({ trust: "staff" })],
  ])("refuses %s without calling Stripe", async (_who, callMeta) => {
    const { server, urls } = stubStripe();
    for (const tool of TOOLS) {
      const { isError, body } = read(
        await server.callTool(tool, { email: "bob@example.com" }, callMeta),
      );
      expect(isError).toBe(true);
      expect(body.code).toBe("PRECONDITION");
    }
    expect(urls).toEqual([]);
  });

  it("bounds the page size", async () => {
    const { server, urls } = stubStripe();
    await server.callTool(PAYMENTS, { limit: 5000 }, ANA);
    await server.callTool(PAYMENTS, { limit: -3 }, ANA);
    const limits = urls.map((url) => Number(url.searchParams.get("limit")));
    expect(limits.every((limit) => limit >= 1 && limit <= 25)).toBe(true);
  });

  it("reports a Stripe failure without echoing the request", async () => {
    const server = createCustomerLookupServer({
      request: async () => {
        throw new Error("boom ana@example.com");
      },
      uploadFile: async () => ({}),
    });
    const { isError, body } = read(await server.callTool(PAYMENTS, {}, ANA));
    expect(isError).toBe(true);
    expect(JSON.stringify(body)).not.toContain("ana@example.com");
  });

  it("is served by the plugin beside the hosted server", async () => {
    const started: Array<{ id: string; toolRisk: unknown }> = [];
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    await plugin({ logger: silent } as any).onStart!({
      org: { id: "org" },
      logger: silent,
      auth: { get: () => ({ methodId: "apiKey", credentials: {} }) },
      config: { get: () => "sk_test_x" },
      mcp: {
        startLocal: async (id: string, init: (ctx: unknown) => unknown, options: any) => {
          const instance = (await init({})) as { listTools(): Promise<Array<{ name: string }>> };
          expect((await instance.listTools()).map((tool) => tool.name)).toEqual(TOOLS);
          started.push({ id, toolRisk: options.toolRisk });
        },
        startExternal: async (options: any) => {
          started.push({ id: options.id, toolRisk: options.toolRisk });
        },
      },
    } as any);
    expect(started.map((server) => server.id)).toEqual(["stripe-customer-lookups", "stripe-mcp"]);
    expect(started[0].toolRisk).toBe(CUSTOMER_LOOKUP_TOOL_RISK);
  });
});
