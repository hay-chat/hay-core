import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * `first_playbook_published` fires once per organization: when a playbook is turned on
 * and the organization had no active playbook before.
 */
const repo = {
  findByStatus: jest.fn<(...args: any[]) => Promise<unknown[]>>(),
  findById: jest.fn<(...args: any[]) => Promise<unknown>>(),
  create: jest.fn<(...args: any[]) => Promise<any>>(),
  update: jest.fn<(...args: any[]) => Promise<unknown>>(),
};
const versions = {
  create: jest.fn<(...args: any[]) => Promise<any>>(),
  findDraftByPlaybookId: jest.fn<(...args: any[]) => Promise<unknown>>(),
  archiveActiveByPlaybookId: jest.fn<(...args: any[]) => Promise<void>>(),
  getNextVersionNumber: jest.fn<(...args: any[]) => Promise<number>>(),
  deleteDraftByPlaybookId: jest.fn<(...args: any[]) => Promise<void>>(),
};
const telemetry = {
  captureEvent: jest.fn(),
  isTelemetryEnabled: jest.fn<() => boolean>(),
};

jest.mock("@server/database/data-source", () => ({
  AppDataSource: { transaction: (run: () => Promise<unknown>) => run() },
}));
jest.mock("../../repositories/playbook.repository", () => ({
  PlaybookRepository: class {
    findByStatus = repo.findByStatus;
    findById = repo.findById;
    create = repo.create;
    update = repo.update;
  },
}));
jest.mock("../../repositories/playbook-version.repository", () => ({
  PlaybookVersionRepository: class {
    create = versions.create;
    findDraftByPlaybookId = versions.findDraftByPlaybookId;
    archiveActiveByPlaybookId = versions.archiveActiveByPlaybookId;
    getNextVersionNumber = versions.getNextVersionNumber;
    deleteDraftByPlaybookId = versions.deleteDraftByPlaybookId;
  },
}));
jest.mock("@server/lib/telemetry", () => telemetry);

import { PlaybookService } from "../../services/playbook.service";
import { PlaybookStatus } from "../../database/entities/playbook.entity";

const service = new PlaybookService();
const actor = { userId: "u1", source: "dashboard" as const };

beforeEach(() => {
  jest.clearAllMocks();
  telemetry.isTelemetryEnabled.mockReturnValue(true);
  repo.findByStatus.mockResolvedValue([]);
  repo.findById.mockResolvedValue({ id: "pb1", organization_id: "o" });
  repo.update.mockResolvedValue({ id: "pb1" });
  repo.create.mockImplementation(async (data: any) => ({ id: "pb1", ...data }));
  versions.create.mockResolvedValue({ id: "v1" });
  versions.findDraftByPlaybookId.mockResolvedValue({ id: "d1", instructions: null });
  versions.getNextVersionNumber.mockResolvedValue(2);
});

describe("first_playbook_published", () => {
  it("fires when publishing a draft in an organization with no active playbook", async () => {
    await service.publishDraft("o", "pb1", "u1", undefined, "setup");

    expect(telemetry.captureEvent).toHaveBeenCalledTimes(1);
    expect(telemetry.captureEvent).toHaveBeenCalledWith("first_playbook_published", {
      userId: "u1",
      organizationId: "o",
      properties: { activation_source: "setup" },
    });
  });

  it("does not fire when the organization already had an active playbook", async () => {
    repo.findByStatus.mockResolvedValue([{ id: "other" }]);

    await service.publishDraft("o", "pb1", "u1");

    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });

  it("fires when a playbook is created or switched to active", async () => {
    await service.createPlaybook(
      "o",
      { title: "T", trigger: "t", status: PlaybookStatus.ACTIVE },
      actor,
    );
    await service.updatePlaybook("o", "pb1", { status: PlaybookStatus.ACTIVE }, actor);

    expect(telemetry.captureEvent).toHaveBeenCalledTimes(2);
  });

  it("ignores drafts, edits that leave the status alone, and updates that find nothing", async () => {
    await service.createPlaybook("o", { title: "T", trigger: "t" }, actor);
    await service.updatePlaybook("o", "pb1", { title: "New" }, actor);
    repo.update.mockResolvedValue(null);
    await service.updatePlaybook("o", "missing", { status: PlaybookStatus.ACTIVE }, actor);

    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });

  it("does no extra lookup when telemetry is off or there is no user", async () => {
    telemetry.isTelemetryEnabled.mockReturnValue(false);
    await service.publishDraft("o", "pb1", "u1");
    telemetry.isTelemetryEnabled.mockReturnValue(true);
    await service.updatePlaybook("o", "pb1", { status: PlaybookStatus.ACTIVE });

    expect(repo.findByStatus).not.toHaveBeenCalled();
    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });
});
