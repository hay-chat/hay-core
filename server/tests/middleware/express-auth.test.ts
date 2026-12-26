import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { TRPCError } from "@trpc/server";
import type { Request, Response } from "express";

/** Express admin routes apply the same organization rules as tRPC procedures. */

const mockRequireAuth = jest.fn<(req: unknown) => Promise<unknown>>();
jest.mock("@server/lib/auth/middleware", () => ({
  requireAuth: mockRequireAuth,
  requireAdmin: jest.fn(),
}));

const mockAssertEnrolled = jest.fn<(user: unknown) => Promise<void>>();
jest.mock("@server/services/mfa.service", () => ({
  mfaService: { assertEnrolledIfRequired: mockAssertEnrolled },
}));

jest.mock("@server/database/data-source", () => ({ AppDataSource: {} }));

import { withAdminAuth } from "@server/middleware/auth";
import { getDatabaseContext } from "@server/database/organization-context";

const ORG_ID = "abcdef12-3456-4abc-8def-abcdef123456";

const owner = (suspendedAt: Date | null = null) => ({
  authMethod: "jwt",
  userOrganization: { organization: { suspendedAt, suspensionReason: null } },
});

async function run(organizationId: string = ORG_ID) {
  const req = {
    path: "/v1/plugins/upload",
    headers: { "x-organization-id": organizationId },
  } as unknown as Request;
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const seen: unknown[] = [];
  const next = jest.fn(() => {
    seen.push(getDatabaseContext());
  });
  await withAdminAuth(req, res as unknown as Response, next);
  return { res, next, seen };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireAuth.mockResolvedValue(owner());
});

describe("withAdminAuth", () => {
  it("continues in the organization's database context", async () => {
    const { res, seen } = await run();

    expect(res.status).not.toHaveBeenCalled();
    expect(seen).toEqual([{ kind: "organization", organizationId: ORG_ID }]);
  });

  it("refuses a suspended organization", async () => {
    mockRequireAuth.mockResolvedValue(owner(new Date()));

    const { res, next } = await run();

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "Organization is suspended",
      type: "ORGANIZATION_SUSPENDED",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses a user who still has to enrol two-factor authentication", async () => {
    mockAssertEnrolled.mockRejectedValue(
      new TRPCError({
        code: "FORBIDDEN",
        message: "This organization requires two-factor authentication",
        cause: { type: "MFA_ENROLMENT_REQUIRED" },
      }),
    );

    const { res, next } = await run();

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "This organization requires two-factor authentication",
      type: "MFA_ENROLMENT_REQUIRED",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("requires a canonical organization id", async () => {
    const { res, next } = await run(ORG_ID.toUpperCase());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
  });
});
