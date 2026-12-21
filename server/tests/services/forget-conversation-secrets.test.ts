const mockDelete = jest.fn();
jest.mock("@server/services/conversation-secret.service", () => ({
  conversationSecretService: { deleteSecrets: (...args: unknown[]) => mockDelete(...args) },
}));

import { forgetConversationSecrets } from "@server/services/conversation-anonymizer";

describe("forgetConversationSecrets", () => {
  beforeEach(() => mockDelete.mockReset());

  it("drops the stored values of every conversation", async () => {
    mockDelete.mockResolvedValue(undefined);
    await forgetConversationSecrets(["a", "b"]);
    expect(mockDelete.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("does not throw when the store is unavailable", async () => {
    mockDelete.mockRejectedValue(new Error("down"));
    await expect(forgetConversationSecrets(["a"])).resolves.toBeUndefined();
  });
});
