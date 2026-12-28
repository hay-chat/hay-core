import { describe, it, expect, jest } from "@jest/globals";
import type { EntityManager } from "typeorm";

jest.mock("@server/services/vector-store.service", () => ({
  vectorStoreService: {
    deleteByConversationIds: jest.fn(async () => 0),
    deleteByMessageIds: jest.fn(async () => 0),
  },
}));
jest.mock("@server/services/conversation-secret.service", () => ({
  conversationSecretService: { deleteSecrets: jest.fn(async () => undefined) },
}));

import { anonymizeConversations } from "@server/services/conversation-anonymizer";

describe("anonymizeConversations", () => {
  it("clears the cached translations along with the other free-text columns", async () => {
    const query = jest.fn<(sql: string, params: unknown[]) => Promise<unknown[]>>(async () => []);
    query.mockResolvedValueOnce([{ id: "c1" }]);
    const manager = {
      query,
      getRepository: () => ({ find: async () => [] }),
    } as unknown as EntityManager;

    await anonymizeConversations(manager, "org-1", ["c1"], {
      title: "[deleted]",
      deleteInsightIssues: true,
    });

    const update = query.mock.calls.find(([sql]) => /UPDATE conversations\s/.test(sql));
    expect(update?.[0]).toContain("translations = NULL");
  });
});
