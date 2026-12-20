/**
 * The user tools only make and edit customer records: staff accounts are
 * managed in Zendesk itself.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../zendesk-client.js", () => ({
  zendeskClient: {
    getUser: vi.fn(),
    createUser: vi.fn(async () => ({ user: { id: 1 } })),
    updateUser: vi.fn(async () => ({ user: { id: 1 } })),
  },
}));

const { zendeskClient } = await import("../zendesk-client.js");
const { usersTools } = await import("../tools/users.js");

const tool = (name) => usersTools.find((t) => t.name === name);

describe("user tools", () => {
  beforeEach(() => vi.clearAllMocks());

  it("takes no role argument", () => {
    expect(Object.keys(tool("create_user").schema)).not.toContain("role");
    expect(Object.keys(tool("update_user").schema)).not.toContain("role");
  });

  it("creates customers only, whatever role is passed", async () => {
    await tool("create_user").handler({ name: "A", email: "a@example.com", role: "admin" });
    expect(zendeskClient.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ role: "end-user" }),
    );
  });

  it("does not update a staff account", async () => {
    zendeskClient.getUser.mockResolvedValue({ user: { id: 7, role: "agent" } });
    const result = await tool("update_user").handler({ id: 7, email: "b@example.com" });
    expect(result.isError).toBe(true);
    expect(zendeskClient.updateUser).not.toHaveBeenCalled();
  });

  it("updates a customer record and never sends a role", async () => {
    zendeskClient.getUser.mockResolvedValue({ user: { id: 8, role: "end-user" } });
    const result = await tool("update_user").handler({ id: 8, name: "B", role: "admin" });
    expect(result.isError).toBeUndefined();
    expect(zendeskClient.updateUser).toHaveBeenCalledWith(8, { name: "B" });
  });
});
