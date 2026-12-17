import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const store = new Map<string, string>();
const client = {
  set: jest.fn(async (key: string, value: string) => {
    store.set(key, value);
  }),
  get: jest.fn(async (key: string) => store.get(key) ?? null),
  del: jest.fn(async (...keys: string[]) => {
    for (const k of keys) store.delete(k);
  }),
};

jest.mock("@server/services/redis.service", () => ({
  redisService: { getClient: () => client },
}));

import { conversationSecretService } from "@server/services/conversation-secret.service";

describe("conversationSecretService", () => {
  beforeEach(() => {
    store.clear();
    process.env.PLUGIN_ENCRYPTION_KEY = "k".repeat(32);
  });

  it("keeps the secrets out of the stored value and reads them back", async () => {
    await conversationSecretService.setSecrets("conv-1", { token: "shopper-session-token" });
    const [stored] = [...store.values()];
    expect(stored).not.toContain("shopper-session-token");
    expect(await conversationSecretService.getSecrets("conv-1")).toEqual({
      token: "shopper-session-token",
    });
  });

  it("returns nothing for a value it cannot read", async () => {
    store.set("hay:conv:secrets:conv-2", "not-a-stored-value");
    expect(await conversationSecretService.getSecrets("conv-2")).toEqual({});
  });

  describe("values from the visitor's page", () => {
    it("never returns them as secrets the server set", async () => {
      await conversationSecretService.mergeVisitorSecrets("c", { customerId: "someone-else" });
      expect(await conversationSecretService.getSecrets("c")).toEqual({});
    });

    it("lets the server's value win on the same key", async () => {
      await conversationSecretService.mergeVisitorSecrets("c", { token: "from-page", a: "page-a" });
      await conversationSecretService.setSecrets("c", { token: "from-server" });
      expect(await conversationSecretService.getPrivateContext("c")).toEqual({
        token: "from-server",
        a: "page-a",
      });
    });

    it("keeps the server's set when the page sends and the page's when the server sets", async () => {
      await conversationSecretService.setSecrets("c", { s: "server-value" });
      await conversationSecretService.mergeVisitorSecrets("c", { v: "page-value" });
      await conversationSecretService.setSecrets("c", { s: "server-value-2" });
      expect(await conversationSecretService.getPrivateContext("c")).toEqual({
        s: "server-value-2",
        v: "page-value",
      });
    });

    it("merges by key, last one wins, so a refreshed token replaces the old one", async () => {
      await conversationSecretService.mergeVisitorSecrets("c", { bearerToken: "old", other: "o" });
      await conversationSecretService.mergeVisitorSecrets("c", { bearerToken: "new" });
      expect(await conversationSecretService.getPrivateContext("c")).toEqual({
        bearerToken: "new",
        other: "o",
      });
    });

    it("stops adding new keys at the cap but still updates existing ones", async () => {
      await conversationSecretService.mergeVisitorSecrets("c", { a: "1", b: "2" }, 2);
      await conversationSecretService.mergeVisitorSecrets("c", { c: "3", a: "9" }, 2);
      expect(await conversationSecretService.getPrivateContext("c")).toEqual({ a: "9", b: "2" });
    });

    it("stores the values encrypted and deletes both sets", async () => {
      await conversationSecretService.mergeVisitorSecrets("c", { t: "page-visible-token" });
      expect([...store.values()].join()).not.toContain("page-visible-token");
      await conversationSecretService.setSecrets("c", { s: "x" });
      await conversationSecretService.deleteSecrets("c");
      expect(store.size).toBe(0);
    });
  });
});
