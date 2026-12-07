/**
 * Post-sale message and claim tools against a mocked Mercado Livre API.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const require = createRequire(import.meta.url);
const { createFakeServer, mockFetch, STAFF, ANON } = require("./harness");
const F = require("./fixtures");
const { registerMessageTools } = require("../tools/messages");
const { registerClaimTools } = require("../tools/claims");
const { resetAccountCache } = require("../lib/account");
const { AGENT_IDS, replyRoute } = require("../lib/messaging");
const { checkMessageText } = require("../lib/text-policy");

let server;
const realFetch = global.fetch;

beforeEach(() => {
  process.env.MERCADOLIVRE_ACCESS_TOKEN = "APP_USR-test";
  resetAccountCache();
  server = createFakeServer();
  registerMessageTools(server);
  registerClaimTools(server);
});

afterEach(() => {
  global.fetch = realFetch;
  delete process.env.MERCADOLIVRE_ACCESS_TOKEN;
});

const CONV_PATH = `/messages/packs/${F.ORDER_ID}/sellers/${F.SELLER_ID}`;
const buyerAsked = F.message(F.BUYER_ID, "Oi, quando chega?", "2026-11-10T10:00:00.000Z");
const sellerAnswered = F.message(F.SELLER_ID, "Chega amanhã!", "2026-11-10T11:00:00.000Z");

const conversationRoute = (conv) => ({ path: CONV_PATH, reply: () => conv });
const postRoute = (reply) => ({ method: "POST", path: CONV_PATH, reply });
/** A signed webchat customer: verified for the store, but not as this Mercado Livre buyer. */
const VERIFIED_WEB = {
  _meta: {
    "chat.hay/customer": {
      trust: "verified",
      source: "webchat_signature",
      externalId: "ext-1",
      email: "ana@example.com",
      phone: null,
    },
  },
};

describe("mercadolivre_get_messages", () => {
  it("reads the conversation without marking it read and says the seller can reply", async () => {
    const { calls } = mockFetch([...F.saleRoutes(), conversationRoute(F.conversation({ messages: [buyerAsked] }))]);
    const res = await server.call(
      "mercadolivre_get_messages",
      { order_id: F.ORDER_ID, buyer_nickname: "ana_souza" },
      ANON,
    );
    expect(res.isError).toBe(false);
    expect(res.data.messages).toEqual([{ from: "buyer", text: "Oi, quando chega?", at: "2026-11-10T10:00:00.000Z", status: "available" }]);
    expect(res.data.conversation).toMatchObject({ status: "active", canReply: true, maxReplyLength: 350 });
    const get = calls.find((c) => c.path === CONV_PATH);
    expect(get.query.get("mark_as_read")).toBe("false");
    expect(get.query.get("tag")).toBe("post_sale");
  });

  it("explains a blocked conversation", async () => {
    mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ status: "blocked", substatus: "blocked_by_fulfillment", messages: [] })),
    ]);
    const res = await server.call("mercadolivre_get_messages", { order_id: F.ORDER_ID }, STAFF);
    expect(res.data.conversation).toMatchObject({ canReply: false, substatus: "blocked_by_fulfillment" });
    expect(res.data.conversation.blockedBecause).toMatch(/Full sale/);
  });

  it("lists sales with unread messages for the seller's team only", async () => {
    mockFetch([
      { path: "/users/me", reply: () => F.me },
      {
        path: "/messages/unread",
        reply: () => ({ user_id: F.SELLER_ID, results: [{ resource: `/packs/${F.PACK_ID}/sellers/${F.SELLER_ID}`, count: 2 }] }),
      },
    ]);
    const staff = await server.call("mercadolivre_get_messages", {}, STAFF);
    expect(staff.data.unread).toEqual([{ saleNumber: F.PACK_ID, unreadMessages: 2 }]);
    const anon = await server.call("mercadolivre_get_messages", {}, ANON);
    expect(anon.error.code).toBe("PRECONDITION");
  });

  it("does not open the conversation when the nickname does not match", async () => {
    const { calls } = mockFetch([...F.saleRoutes()]);
    const res = await server.call("mercadolivre_get_messages", { order_id: F.ORDER_ID, buyer_nickname: "x" }, ANON);
    expect(res.error.code).toBe("PRECONDITION");
    expect(calls.some((c) => c.path === CONV_PATH)).toBe(false);
  });
});

describe("mercadolivre_send_message", () => {
  it("refuses anyone but the seller's team, even with the right sale number and nickname", async () => {
    const { calls } = mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ messages: [buyerAsked] })),
      postRoute(() => ({ id: "abc", status: "available" })),
    ]);
    for (const args of [
      { order_id: F.ORDER_ID, text: "Olá!", buyer_nickname: "ana_souza" },
      { order_id: F.ORDER_ID, text: "Olá!" },
      { order_id: "999999999999", text: "Olá!", buyer_nickname: "ana_souza" },
    ]) {
      for (const caller of [ANON, VERIFIED_WEB]) {
        const res = await server.call("mercadolivre_send_message", args, caller);
        expect(res.error.code).toBe("PRECONDITION");
        expect(res.error.message).toMatch(/seller's team/);
      }
    }
    // Refused before Mercado Livre was asked anything: no existence oracle, nothing posted.
    expect(calls).toEqual([]);
  });

  it("replies to the buyer through the Brazilian messaging agent", async () => {
    const { calls } = mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ messages: [buyerAsked] })),
      postRoute(() => ({ id: "abc", status: "available" })),
    ]);
    const res = await server.call(
      "mercadolivre_send_message",
      { order_id: F.ORDER_ID, text: "Olá! Seu pedido chega amanhã.\r\nObrigado!" },
      STAFF,
    );
    expect(res.isError).toBe(false);
    expect(res.data.summary).toBe("Sent to the buyer on Mercado Livre.");
    const post = calls.find((c) => c.method === "POST");
    expect(post.query.get("tag")).toBe("post_sale");
    expect(post.body).toEqual({
      from: { user_id: String(F.SELLER_ID) },
      to: { user_id: AGENT_IDS.MLB },
      text: "Olá! Seu pedido chega amanhã.\nObrigado!",
    });
  });

  it("posts to the conversation route the GET reported", async () => {
    const path = `/packs/${F.ORDER_ID}/sellers/${F.SELLER_ID}/conversations/resale-seller`;
    const { calls } = mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ path, messages: [buyerAsked] })),
      { method: "POST", path: `${CONV_PATH}/conversations/resale-seller`, reply: () => ({ status: 202, body: { status: "pending_review" } }) },
    ]);
    const res = await server.call("mercadolivre_send_message", { order_id: F.ORDER_ID, text: "Olá!" }, STAFF);
    expect(res.data.summary).toMatch(/reviewing/);
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/conversations/resale-seller"))).toBe(true);
  });

  it("refuses to start a conversation the buyer has not started", async () => {
    const { calls } = mockFetch([...F.saleRoutes(), conversationRoute(F.conversation({ messages: [] }))]);
    const res = await server.call("mercadolivre_send_message", { order_id: F.ORDER_ID, text: "Olá!" }, STAFF);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toMatch(/does not let the seller start/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("waits for the buyer when the seller wrote last", async () => {
    const { calls } = mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ messages: [buyerAsked, sellerAnswered] })),
    ]);
    const res = await server.call("mercadolivre_send_message", { order_id: F.ORDER_ID, text: "Mais algo?" }, STAFF);
    expect(res.error.message).toMatch(/one message at a time/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("does not send in a blocked conversation and says why", async () => {
    const { calls } = mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ status: "blocked", substatus: "blocked_by_mediation", messages: [buyerAsked] })),
    ]);
    const res = await server.call("mercadolivre_send_message", { order_id: F.ORDER_ID, text: "Olá!" }, STAFF);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { substatus: "blocked_by_mediation" } });
    expect(res.error.message).toMatch(/mediation/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses text Mercado Livre would reject, before any request", async () => {
    const { calls } = mockFetch([]);
    const bad = [
      "a".repeat(351),
      "Obrigado! 😀",
      "Fale comigo em ana@loja.com",
      "Pague por aqui: https://mpago.la/abc",
      "Siga https://instagram.com/loja",
      "Veja <b>aqui",
    ];
    for (const text of bad) {
      const res = await server.call("mercadolivre_send_message", { order_id: F.ORDER_ID, text }, STAFF);
      expect(res.error.code, text).toBe("BAD_INPUT");
    }
    expect(calls).toHaveLength(0);
  });

  it("turns a 403 from Mercado Livre into a clear refusal", async () => {
    mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ messages: [buyerAsked] })),
      postRoute(() => ({ status: 403, body: { code: "forbidden", message: "blocked_conversation_send_message_forbidden" } })),
    ]);
    const res = await server.call("mercadolivre_send_message", { order_id: F.ORDER_ID, text: "Olá!" }, STAFF);
    expect(res.error.code).toBe("PRECONDITION");
    expect(res.error.message).toContain("blocked_conversation_send_message_forbidden");
  });

  it("reports a moderated message honestly", async () => {
    mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ messages: [buyerAsked] })),
      postRoute(() => ({ status: "moderated", message_moderation: { status: "rejected", reason: "AUTOMATIC_MESSAGE" } })),
    ]);
    const res = await server.call("mercadolivre_send_message", { order_id: F.ORDER_ID, text: "Olá!" }, STAFF);
    expect(res.data.summary).toMatch(/moderated.*AUTOMATIC_MESSAGE.*will not see it/);
  });

  it("never retries a POST that may have gone through", async () => {
    let posts = 0;
    mockFetch([
      ...F.saleRoutes(),
      conversationRoute(F.conversation({ messages: [buyerAsked] })),
      postRoute(() => {
        posts += 1;
        return { status: 502, body: { message: "bad gateway" } };
      }),
    ]);
    const res = await server.call("mercadolivre_send_message", { order_id: F.ORDER_ID, text: "Olá!" }, STAFF);
    expect(res.error.code).toBe("OUTCOME_UNKNOWN");
    expect(posts).toBe(1);
  });
});

describe("messaging rules", () => {
  it("addresses the buyer directly outside the agent-routed sites", () => {
    expect(
      replyRoute({ packId: "1", sellerId: "2", siteId: "MLA", buyerId: "3", conversationPath: "/packs/1/sellers/2" }),
    ).toEqual({ path: "/messages/packs/1/sellers/2", to: "3" });
    expect(
      replyRoute({ packId: "1", sellerId: "2", siteId: "MLM", buyerId: "3", conversationPath: "/packs/1/sellers/2/conversations/resale-seller" }),
    ).toEqual({ path: "/messages/packs/1/sellers/2/conversations/resale-seller", to: AGENT_IDS.MLM });
  });

  it("normalises typography to Latin-1", () => {
    expect(checkMessageText("“Olá” – já enviamos…")).toBe('"Olá" - já enviamos...');
  });
});

describe("mercadolivre_get_claims", () => {
  const claimRoutes = [
    { path: "/post-purchase/v1/claims/search", reply: () => ({ paging: { total: 1 }, data: [F.claim()] }) },
    {
      path: `/post-purchase/v1/claims/${F.claim().id}/detail`,
      reply: () => ({
        title: "Reclamação aberta",
        description: "Responda até 25/11.",
        problem: "O produto não chegou",
        action_responsible: "seller",
        due_date: "2026-11-25T00:00:00.000-03:00",
      }),
    },
  ];

  it("describes the claims of a sale for the verified buyer", async () => {
    mockFetch([...F.saleRoutes(), ...claimRoutes]);
    const res = await server.call(
      "mercadolivre_get_claims",
      { order_id: F.ORDER_ID, buyer_nickname: "ANA_SOUZA" },
      ANON,
    );
    expect(res.isError).toBe(false);
    expect(res.data.claims[0]).toMatchObject({
      status: "opened",
      reason: "product not received",
      stageText: "buyer and seller are talking it out",
      situation: { waitingOn: "seller", problem: "O produto não chegou" },
      sellerActions: [{ action: "refund", dueDate: "2026-11-25T00:00:00.000-03:00" }],
    });
    expect(res.data.note).toMatch(/cannot act on claims/);
  });

  it("includes the return's status and where the money is", async () => {
    const returnClaim = F.claim({ type: "returns", related_entities: ["return"] });
    mockFetch([
      { path: "/users/me", reply: () => F.me },
      { path: `/post-purchase/v1/claims/${returnClaim.id}`, reply: () => returnClaim },
      { path: `/post-purchase/v1/claims/${returnClaim.id}/detail`, reply: () => ({ status: 404, body: {} }) },
      {
        path: `/post-purchase/v2/claims/${returnClaim.id}/returns`,
        reply: () => ({
          status: "shipped",
          status_money: "retained",
          refund_at: "delivered",
          shipments: [{ status: "shipped", tracking_number: "RT1", destination: { name: "seller_address" } }],
        }),
      },
    ]);
    const res = await server.call("mercadolivre_get_claims", { claim_id: String(returnClaim.id) }, STAFF);
    expect(res.data.claim.return).toMatchObject({
      statusText: "on the way back to the seller (money held)",
      money: "held by Mercado Livre",
      refundWhen: "3 days after the seller receives it",
      shipments: [{ trackingNumber: "RT1", to: "seller_address" }],
    });
  });

  it("checks the buyer before showing a claim looked up by id", async () => {
    mockFetch([
      ...F.saleRoutes(),
      { path: `/post-purchase/v1/claims/${F.claim().id}`, reply: () => F.claim() },
    ]);
    const res = await server.call("mercadolivre_get_claims", { claim_id: String(F.claim().id) }, ANON);
    expect(res.error).toMatchObject({ code: "PRECONDITION", details: { reason: "IDENTITY_REQUIRED" } });
  });

  it("lists the seller's open claims for the team", async () => {
    const { calls } = mockFetch([
      { path: "/users/me", reply: () => F.me },
      { path: "/post-purchase/v1/claims/search", reply: () => ({ paging: { total: 1 }, data: [F.claim()] }) },
    ]);
    const res = await server.call("mercadolivre_get_claims", {}, STAFF);
    expect(res.data.total).toBe(1);
    const search = calls.find((c) => c.path === "/post-purchase/v1/claims/search");
    expect(search.query.get("players.role")).toBe("respondent");
    expect(search.query.get("players.user_id")).toBe(String(F.SELLER_ID));
    expect(search.query.get("status")).toBe("opened");
  });

  it("maps an unknown claim to NOT_FOUND", async () => {
    mockFetch([
      { path: "/users/me", reply: () => F.me },
      { path: /^\/post-purchase\/v1\/claims\/\d+$/, reply: () => ({ status: 404, body: { message: "not found" } }) },
    ]);
    const res = await server.call("mercadolivre_get_claims", { claim_id: "123456789" }, STAFF);
    expect(res.error.code).toBe("NOT_FOUND");
  });
});
