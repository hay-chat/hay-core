import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * organizations.delete is for a signed-in owner. An API-token caller is refused cleanly
 * (it used to reach the owner lookup with its synthetic "api-token-<id>" user id and fail
 * there with a Postgres 500), and nothing is deleted.
 */

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const mockFindOne = jest.fn<(id: string) => Promise<unknown>>();
const mockDeleteWithData = jest.fn<(org: unknown, opts: unknown) => Promise<void>>();
jest.mock("@server/services/organization.service", () => ({
  organizationService: {
    findOne: (id: string) => mockFindOne(id),
    deleteWithData: (org: unknown, opts: unknown) => mockDeleteWithData(org, opts),
  },
}));

const mockUserOrgFindOne = jest.fn<(q: unknown) => Promise<unknown>>();
jest.mock("@server/database/data-source", () => ({
  AppDataSource: {
    getRepository: () => ({ findOne: (q: unknown) => mockUserOrgFindOne(q) }),
  },
}));

jest.mock("@server/services/operator-events.service", () => ({
  notifyOperator: jest.fn(async () => undefined),
}));

import { organizationsRouter } from "@server/routes/v1/organizations";
import type { Context } from "@server/trpc/context";

const ORG_ID = "11111111-1111-4111-8111-111111111111";

const ctxFor = (userId: string, authMethod: string) =>
  ({
    user: {
      id: userId,
      authMethod,
      hasScope: () => true,
      getRole: () => "owner",
      userOrganization: { organization: {} },
    },
    organizationId: ORG_ID,
    req: { headers: {} },
    res: {},
  }) as unknown as Context;

describe("organizations.delete with an API token", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOne.mockResolvedValue({ id: ORG_ID, name: "Audit: docs.test" });
  });

  it("refuses with FORBIDDEN and deletes nothing", async () => {
    const caller = organizationsRouter.createCaller(
      ctxFor("api-token-82af62fa-076a-4f44-890a-e9d98a7b7059", "apikey"),
    );

    await expect(caller.delete()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mockUserOrgFindOne).not.toHaveBeenCalled();
    expect(mockDeleteWithData).not.toHaveBeenCalled();
  });
});
