/**
 * Telemetry must be entirely optional: with no POSTHOG_KEY the server should
 * never construct a PostHog client, never make an outbound request, and never
 * turn a handled error into a second failure.
 */
describe("Server telemetry", () => {
  const originalKey = process.env["POSTHOG_KEY"];

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env["POSTHOG_KEY"];
    } else {
      process.env["POSTHOG_KEY"] = originalKey;
    }
    jest.resetModules();
  });

  const loadTelemetry = async (key?: string) => {
    if (key === undefined) {
      delete process.env["POSTHOG_KEY"];
    } else {
      process.env["POSTHOG_KEY"] = key;
    }
    jest.resetModules();
    return import("@server/lib/telemetry");
  };

  describe("without POSTHOG_KEY", () => {
    it("stays disabled after init", async () => {
      const telemetry = await loadTelemetry();

      telemetry.initTelemetry();

      expect(telemetry.isTelemetryEnabled()).toBe(false);
    });

    it("swallows captures instead of throwing", async () => {
      const telemetry = await loadTelemetry();
      telemetry.initTelemetry();

      expect(() => telemetry.captureException(new Error("boom"))).not.toThrow();
      expect(() =>
        telemetry.captureException(new Error("boom"), {
          userId: "user-1",
          organizationId: "org-1",
        }),
      ).not.toThrow();
    });

    it("shuts down cleanly when it was never enabled", async () => {
      const telemetry = await loadTelemetry();

      await expect(telemetry.shutdownTelemetry()).resolves.toBeUndefined();
    });

    it("swallows product events instead of throwing", async () => {
      const telemetry = await loadTelemetry();
      telemetry.initTelemetry();

      expect(() =>
        telemetry.captureEvent("first_playbook_published", {
          userId: "user-1",
          organizationId: "org-1",
        }),
      ).not.toThrow();
    });

    it("is a no-op even when init was never called", async () => {
      const telemetry = await loadTelemetry();

      expect(telemetry.isTelemetryEnabled()).toBe(false);
      expect(() => telemetry.captureException(new Error("boom"))).not.toThrow();
    });
  });

  describe("with POSTHOG_KEY", () => {
    it("enables after init and disables again after shutdown", async () => {
      const telemetry = await loadTelemetry("phc_test_key");

      telemetry.initTelemetry();
      expect(telemetry.isTelemetryEnabled()).toBe(true);

      await telemetry.shutdownTelemetry();
      expect(telemetry.isTelemetryEnabled()).toBe(false);
    });
  });

  describe("captureEvent", () => {
    const capture = jest.fn();

    beforeEach(() => {
      capture.mockReset();
      jest.doMock("posthog-node", () => ({
        PostHog: class {
          capture = capture;
          shutdown = async () => undefined;
        },
      }));
    });

    afterEach(() => {
      jest.dontMock("posthog-node");
    });

    it("sends the event for the user, grouped by organization", async () => {
      const telemetry = await loadTelemetry("phc_test_key");
      telemetry.initTelemetry();

      telemetry.captureEvent("first_playbook_published", {
        userId: "user-1",
        organizationId: "org-1",
        properties: { activation_source: "dashboard" },
      });

      expect(capture).toHaveBeenCalledWith({
        distinctId: "user-1",
        event: "first_playbook_published",
        groups: { organization: "org-1" },
        properties: expect.objectContaining({
          activation_source: "dashboard",
          source: "server",
        }),
      });
      await telemetry.shutdownTelemetry();
    });

    it("never lets a PostHog failure reach the caller", async () => {
      capture.mockImplementation(() => {
        throw new Error("network down");
      });
      const telemetry = await loadTelemetry("phc_test_key");
      telemetry.initTelemetry();

      expect(() =>
        telemetry.captureEvent("first_playbook_published", {
          userId: "user-1",
          organizationId: "org-1",
        }),
      ).not.toThrow();
      await telemetry.shutdownTelemetry();
    });
  });
});
