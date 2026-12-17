import { describe, it, expect } from "@jest/globals";
import { assertCanGrantMembership } from "@server/lib/auth/membership-grants";
import type { AuthUser } from "@server/lib/auth/AuthUser";
import {
  getDefaultScopesForRole,
  hasRequiredScope,
  type Action,
  type Resource,
} from "@server/types/scopes";

// Like a real membership: the role's own permissions plus the extra ones.
const caller = (role: string, scopes: string[]) =>
  ({
    getRole: () => role,
    hasScope: (resource: string, action: string) =>
      hasRequiredScope(resource as Resource, action as Action, [
        ...getDefaultScopesForRole(role as Parameters<typeof getDefaultScopesForRole>[0]),
        ...scopes,
      ]),
  }) as unknown as AuthUser;

describe("assertCanGrantMembership", () => {
  it("lets only owners grant, change or remove the owner role", () => {
    const admin = caller("admin", ["*:*"]);
    expect(() => assertCanGrantMembership(admin, { role: "owner" })).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    expect(() => assertCanGrantMembership(admin, { role: "member", currentRole: "owner" })).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    expect(() =>
      assertCanGrantMembership(admin, { role: "admin", currentRole: "member" }),
    ).not.toThrow();
    expect(() =>
      assertCanGrantMembership(caller("owner", ["*:*"]), { role: "owner" }),
    ).not.toThrow();
  });

  it("refuses permissions the caller does not hold", () => {
    const manager = caller("member", ["organization_members:manage", "documents:read"]);
    expect(() =>
      assertCanGrantMembership(manager, { role: "member", permissions: ["documents:read"] }),
    ).not.toThrow();
    expect(() =>
      assertCanGrantMembership(manager, { role: "member", permissions: ["api_keys:create"] }),
    ).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
    expect(() =>
      assertCanGrantMembership(manager, { role: "member", permissions: ["documents:*"] }),
    ).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  });

  it("refuses a role that carries permissions the caller does not hold", () => {
    const manager = caller("member", ["organization_members:manage"]);
    expect(() => assertCanGrantMembership(manager, { role: "member" })).not.toThrow();
    expect(() => assertCanGrantMembership(manager, { role: "viewer" })).not.toThrow();
    expect(() => assertCanGrantMembership(manager, { role: "contributor" })).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    expect(() =>
      assertCanGrantMembership(caller("admin", []), { role: "contributor" }),
    ).not.toThrow();
  });

  it("refuses malformed permissions", () => {
    expect(() =>
      assertCanGrantMembership(caller("owner", ["*:*"]), { role: "member", permissions: ["all"] }),
    ).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
  });

  it("lets only owners and admins grant, change or remove the admin role", () => {
    const manager = caller("member", [
      "organization_members:manage",
      "organization_invitations:invite",
    ]);
    expect(() => assertCanGrantMembership(manager, { role: "admin" })).toThrow(
      expect.objectContaining({ code: "FORBIDDEN" }),
    );
    expect(() =>
      assertCanGrantMembership(manager, { role: "member", currentRole: "admin" }),
    ).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
    expect(() => assertCanGrantMembership(manager, { role: "member" })).not.toThrow();
    expect(() =>
      assertCanGrantMembership(caller("admin", ["*:*"]), { role: "member", currentRole: "admin" }),
    ).not.toThrow();
  });
});
