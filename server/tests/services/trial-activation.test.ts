import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * `trial_activated` fires once per organization, under its owner, with the first-touch
 * attribution stored at signup.
 */
const telemetry = { captureEvent: jest.fn() };
const query = jest.fn<(sql: string, params: unknown[]) => Promise<unknown>>();

jest.mock("@server/lib/telemetry", () => telemetry);
jest.mock("@server/database/data-source", () => ({ AppDataSource: { query } }));

import {
  reportTrialActivation,
  resetTrialActivationCache,
} from "../../services/trial-activation.service";

const attribution = {
  utm_source: "google",
  utm_medium: "cpc",
  utm_campaign: "test",
  utm_term: "x",
  gclid: "TEST",
};

/** The database: one organization, not activated, owned by `owner-1`. */
function database(options: { activated?: boolean; owner?: string | null; attribution?: unknown }) {
  let activated = options.activated ?? false;
  query.mockImplementation(async (sql: string) => {
    if (sql.includes("UPDATE organizations")) {
      if (activated) return [[], 0];
      activated = true;
      return [
        [
          {
            first_touch_attribution: options.attribution ?? null,
            created_at: new Date(Date.now() - 3 * 86_400_000),
          },
        ],
        1,
      ];
    }
    return options.owner === null ? [] : [{ user_id: options.owner ?? "owner-1" }];
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  resetTrialActivationCache();
});

describe("trial_activated", () => {
  it("fires under the owner with the signup's attribution", async () => {
    database({ attribution });

    expect(await reportTrialActivation("org-1", "action_approved", "approver-9")).toBe(true);

    expect(telemetry.captureEvent).toHaveBeenCalledTimes(1);
    expect(telemetry.captureEvent).toHaveBeenCalledWith("trial_activated", {
      userId: "owner-1",
      organizationId: "org-1",
      properties: {
        ...attribution,
        $set_once: {
          first_touch_utm_source: "google",
          first_touch_utm_medium: "cpc",
          first_touch_utm_campaign: "test",
          first_touch_utm_term: "x",
          first_touch_gclid: "TEST",
        },
        trigger: "action_approved",
        days_since_signup: 3,
      },
    });
  });

  it("fires once: later resolutions and approvals stay quiet", async () => {
    database({});

    await reportTrialActivation("org-1", "resolution");
    await reportTrialActivation("org-1", "resolution");
    await reportTrialActivation("org-1", "action_approved", "approver-9");

    expect(telemetry.captureEvent).toHaveBeenCalledTimes(1);
    // The second and third calls never reach the database.
    expect(query.mock.calls.filter(([sql]) => sql.includes("UPDATE organizations"))).toHaveLength(
      1,
    );
  });

  it("stays quiet for an organization another worker already activated", async () => {
    database({ activated: true });

    expect(await reportTrialActivation("org-1", "resolution")).toBe(false);
    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });

  it("carries no attribution when the signup had none", async () => {
    database({});

    await reportTrialActivation("org-1", "resolution");

    expect(telemetry.captureEvent).toHaveBeenCalledWith("trial_activated", {
      userId: "owner-1",
      organizationId: "org-1",
      properties: { trigger: "resolution", days_since_signup: 3 },
    });
  });

  it("falls back to the approver when the organization has no owner", async () => {
    database({ owner: null });

    await reportTrialActivation("org-1", "action_approved", "approver-9");

    expect(telemetry.captureEvent).toHaveBeenCalledWith(
      "trial_activated",
      expect.objectContaining({ userId: "approver-9" }),
    );
  });

  it("never throws when the database fails", async () => {
    query.mockRejectedValue(new Error("connection lost"));

    await expect(reportTrialActivation("org-1", "resolution")).resolves.toBe(false);
    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });
});
