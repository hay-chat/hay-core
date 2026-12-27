import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FakeWebSocket, mockFetch, mountChat } from "./chatHarness";

vi.mock("../useDPoP", async () => (await import("./chatHarness")).dpopMock());

/**
 * D1: the store's customer id links a conversation only with the signature
 * the store's server computed, so the widget sends both, together, with the
 * signature's expiry when it has one.
 */

describe("useChat create sends the signed customer id", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;
  let createBodies: Record<string, unknown>[];

  beforeEach(() => {
    // The identity the page set last lives in a module: start each test clean.
    vi.resetModules();
    FakeWebSocket.instances = [];
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    vi.spyOn(console, "error").mockImplementation(() => {});
    sessionStorage.clear();
    createBodies = [];
    mockFetch({
      "publicConversations.create": (body) => {
        createBodies.push(body);
        return { data: { id: "conv-1", nonce: "n1", createdAt: "2026-10-28T10:00:00.000Z" } };
      },
      "publicConversations.sendMessage": () => ({
        data: { messageId: "u1", nonce: "n2", createdAt: "2026-10-28T10:00:01.000Z" },
      }),
      "publicConversations.getMessages": () => ({ data: { nonce: "n3", messages: [] } }),
    });
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  async function firstCreateBody(config: Parameters<typeof mountChat>[0]) {
    const { chat, unmount } = await mountChat(config);
    await chat.sendMessage("Hi");
    unmount();
    return createBodies[0];
  }

  it("sends the id with its signature", async () => {
    expect(
      await firstCreateBody({
        customerExternalId: "ana@shop.com",
        customerExternalIdSignature: "ab".repeat(32),
      }),
    ).toMatchObject({
      customerExternalId: "ana@shop.com",
      customerExternalIdSignature: "ab".repeat(32),
    });
  });

  it("sends neither when no customer is configured", async () => {
    const body = await firstCreateBody({ customerExternalIdSignature: "ab".repeat(32) });
    expect(body).not.toHaveProperty("customerExternalId");
    expect(body).not.toHaveProperty("customerExternalIdSignature");
  });

  it("sends an unsigned id as nothing at all", async () => {
    const body = await firstCreateBody({ customerExternalId: "ana@shop.com" });
    expect(body).not.toHaveProperty("customerExternalId");
  });

  const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;
  const identity = (expiresAt: number, signature = "ab".repeat(32)) => ({
    customerExternalId: "ana@shop.com",
    customerExternalIdExpiresAt: expiresAt,
    customerExternalIdSignature: signature,
  });

  it("sends the expiry with an expiring signature, without asking for a fresh one", async () => {
    const refreshCustomerIdentity = vi.fn();
    const config = identity(inSeconds(3600));
    expect(await firstCreateBody({ ...config, refreshCustomerIdentity })).toMatchObject(config);
    expect(refreshCustomerIdentity).not.toHaveBeenCalled();
  });

  it.each([
    ["close to its expiry", 30],
    ["expired", -600],
  ])("asks the page for a fresh identity when the signature is %s", async (_label, left) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fresh = identity(inSeconds(3600), "cd".repeat(32));
    const refreshCustomerIdentity = vi.fn(async () => fresh);

    const body = await firstCreateBody({ ...identity(inSeconds(left)), refreshCustomerIdentity });

    expect(refreshCustomerIdentity).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject(fresh);
    expect(warn).not.toHaveBeenCalled();
  });

  it("an expired identity nobody refreshes still starts the chat, with one warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { chat, unmount } = await mountChat(identity(inSeconds(-600)));

    await chat.sendMessage("Hi");
    unmount();

    // Sent as it is: the server decides (the visitor's clock may be wrong) and
    // treats the visitor as anonymous.
    expect(createBodies).toHaveLength(1);
    expect(createBodies[0]).toMatchObject({ customerExternalId: "ana@shop.com" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/expired.*anonymous/);
    expect(chat.messages.value.some((m) => m.content === "Hi")).toBe(true);
  });

  it("a refresh that fails does not stop the chat or loop", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const refreshCustomerIdentity = vi.fn(async () => {
      throw new Error("offline");
    });

    const body = await firstCreateBody({ ...identity(inSeconds(-600)), refreshCustomerIdentity });

    expect(refreshCustomerIdentity).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ customerExternalId: "ana@shop.com" });
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(/failed/);
  });

  it("a refresh that returns null signs the visitor out", async () => {
    const body = await firstCreateBody({
      ...identity(inSeconds(10)),
      refreshCustomerIdentity: () => null,
    });
    expect(body).not.toHaveProperty("customerExternalId");
    expect(body).not.toHaveProperty("customerExternalIdSignature");
    expect(body).not.toHaveProperty("customerExternalIdExpiresAt");
  });

  it("HayChat.setCustomer replaces the configured customer, and null removes it", async () => {
    const { setCustomer } = await import("@/utils/customerIdentity");
    const fresh = identity(inSeconds(3600), "ef".repeat(32));
    setCustomer(fresh);
    expect(await firstCreateBody(identity(inSeconds(-600)))).toMatchObject(fresh);

    createBodies = [];
    sessionStorage.clear();
    setCustomer(null);
    expect(await firstCreateBody(identity(inSeconds(3600)))).not.toHaveProperty(
      "customerExternalId",
    );
  });
});
