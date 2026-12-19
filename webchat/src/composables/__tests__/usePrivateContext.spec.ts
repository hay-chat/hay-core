import { describe, it, expect, beforeEach, vi } from "vitest";
import { privateContextBody, setPrivateContext } from "../usePrivateContext";
import { addPrivateContext, privateContext } from "@/utils/privateContext";
import { useConversation } from "../useConversation";
import { installHostApi } from "../../loader/hostApi";
import { contextStore } from "../useWidgetContext";

const TOKEN = "visitor-bearer-token-123";

describe("private context in the widget", () => {
  beforeEach(() => {
    for (const key of Object.keys(privateContext)) delete privateContext[key];
    setPrivateContext(privateContext); // what chat.ts does when the chat mounts
    delete window.HayChat;
    localStorage.clear();
    sessionStorage.clear();
  });

  it("merges by key, last one wins", () => {
    addPrivateContext({ bearerToken: "old", other: "o" });
    addPrivateContext({ bearerToken: "new" });
    expect(privateContextBody()).toEqual({ privateContext: { bearerToken: "new", other: "o" } });
  });

  it("ignores bad input without throwing", () => {
    expect(() => addPrivateContext(null)).not.toThrow();
    expect(() => addPrivateContext("token")).not.toThrow();
    const throwing = Object.defineProperty({}, "t", {
      enumerable: true,
      get: () => {
        throw new Error("host page getter");
      },
    });
    expect(() => addPrivateContext(throwing)).not.toThrow();
    addPrivateContext({ n: 5, o: { a: 1 }, empty: "", ok: "v" });
    expect(privateContextBody()).toEqual({ privateContext: { ok: "v" } });
  });

  it("keeps at most 32 values, still updating the ones it has", () => {
    addPrivateContext(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "v"])));
    addPrivateContext({ k0: "new", extra: "x", big: "x".repeat(8193) });
    const sent = privateContextBody().privateContext!;
    expect(Object.keys(sent)).toHaveLength(32);
    expect(sent).toMatchObject({ k0: "new" });
    expect(sent).not.toHaveProperty("extra");
  });

  it("sends nothing when there is nothing", () => {
    expect(privateContextBody()).toEqual({});
  });

  it("is not persisted anywhere nor mixed into the AI's context", () => {
    addPrivateContext({ bearerToken: TOKEN });
    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN);
    expect(JSON.stringify(contextStore.value)).not.toContain(TOKEN);
  });

  it("works from the page before and after the chat mounts, without recording the value", () => {
    setPrivateContext({});
    const calls = installHostApi();
    window.HayChat!.addPrivateContext!({ bearerToken: "first-token-value" });
    expect(() => window.HayChat!.addPrivateContext!(undefined as never)).not.toThrow();
    expect(calls).toEqual([]);

    setPrivateContext(privateContext);
    expect(privateContextBody()).toEqual({ privateContext: { bearerToken: "first-token-value" } });

    window.HayChat!.addPrivateContext!({ bearerToken: TOKEN, bad: 3 as unknown as string });
    expect(privateContextBody()).toEqual({ privateContext: { bearerToken: TOKEN } });
  });

  it("goes in the body of every send, not in the context", async () => {
    addPrivateContext({ bearerToken: TOKEN });
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ result: { data: { messageId: "m", nonce: "n", error: null } } }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const api = useConversation({ baseUrl: "https://api.test", organizationId: "org" } as never);
    await api.sendMessage("c1", "hi", "proof", { page: "/cart" });
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body,
    );
    expect(body.privateContext).toEqual({ bearerToken: TOKEN });
    expect(JSON.stringify(body.context)).not.toContain(TOKEN);
    vi.unstubAllGlobals();
  });
});
