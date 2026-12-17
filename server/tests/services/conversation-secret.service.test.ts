import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const store = new Map<string, string>();
const client = {
  set: jest.fn(async (key: string, value: string) => {
    store.set(key, value);
  }),
  get: jest.fn(async (key: string) => store.get(key) ?? null),
  del: jest.fn(async (key: string) => {
    store.delete(key);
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
});
