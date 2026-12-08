import { describe, it, expect, jest, beforeEach } from "@jest/globals";

/**
 * `store_connected` fires on the change that takes a store plugin from not connected to
 * connected, and says whether it is the organization's first store.
 */
type Instance = {
  enabled: boolean;
  authValidatedAt?: Date;
  plugin: { pluginId: string };
};

const state = { instances: [] as Instance[] };
const manifests: Record<string, { marketplaceCategory?: string; capabilities: string[] }> = {
  "shop-oauth": { marketplaceCategory: "commerce", capabilities: ["mcp", "auth"] },
  "shop-keys": { marketplaceCategory: "commerce", capabilities: ["mcp"] },
  helpdesk: { marketplaceCategory: "support", capabilities: ["mcp", "auth"] },
};
const telemetry = {
  captureEvent: jest.fn(),
  isTelemetryEnabled: jest.fn<() => boolean>(),
};
const findByOrganization = jest.fn(async () => state.instances.map((i) => ({ ...i })));

jest.mock("@server/repositories/plugin-instance.repository", () => ({
  pluginInstanceRepository: { findByOrganization },
}));
jest.mock("@server/services/plugin-manager.service", () => ({
  pluginManagerService: {
    getPlugin: (id: string) => (manifests[id] ? { manifest: manifests[id] } : undefined),
  },
}));
jest.mock("@server/lib/telemetry", () => telemetry);

import { watchStoreConnection } from "../../services/store-connection-events";

const instance = (pluginId: string, enabled: boolean, validated = false): Instance => ({
  enabled,
  authValidatedAt: validated ? new Date() : undefined,
  plugin: { pluginId },
});

beforeEach(() => {
  jest.clearAllMocks();
  telemetry.isTelemetryEnabled.mockReturnValue(true);
  state.instances = [];
});

describe("store_connected", () => {
  it("fires for the first store once it is enabled and its credentials are validated", async () => {
    state.instances = [instance("shop-oauth", true)];
    const report = await watchStoreConnection("o", "u1", "shop-oauth");
    state.instances = [instance("shop-oauth", true, true)];
    await report();

    expect(telemetry.captureEvent).toHaveBeenCalledWith("store_connected", {
      userId: "u1",
      organizationId: "o",
      properties: { platform: "shop-oauth", first_store: true },
    });
  });

  it("counts a store without an auth step as connected when it is enabled", async () => {
    state.instances = [instance("shop-oauth", true, true)];
    const report = await watchStoreConnection("o", "u1", "shop-keys");
    state.instances.push(instance("shop-keys", true));
    await report();

    expect(telemetry.captureEvent).toHaveBeenCalledWith("store_connected", {
      userId: "u1",
      organizationId: "o",
      properties: { platform: "shop-keys", first_store: false },
    });
  });

  it("stays quiet when the change did not connect the store", async () => {
    // OAuth tokens stored while the plugin is still disabled, then nothing else.
    const report = await watchStoreConnection("o", "u1", "shop-oauth");
    state.instances = [instance("shop-oauth", false, true)];
    await report();

    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });

  it("does not fire again for a store that was already connected", async () => {
    state.instances = [instance("shop-oauth", true, true)];
    const report = await watchStoreConnection("o", "u1", "shop-oauth");
    await report();

    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });

  it("does no lookups for other plugins, without a user, or without telemetry", async () => {
    await (
      await watchStoreConnection("o", "u1", "helpdesk")
    )();
    await (
      await watchStoreConnection("o", undefined, "shop-oauth")
    )();
    telemetry.isTelemetryEnabled.mockReturnValue(false);
    await (
      await watchStoreConnection("o", "u1", "shop-oauth")
    )();

    expect(findByOrganization).not.toHaveBeenCalled();
    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });

  it("never throws when the lookup fails", async () => {
    findByOrganization.mockRejectedValueOnce(new Error("db down"));
    const report = await watchStoreConnection("o", "u1", "shop-oauth");

    await expect(report()).resolves.toBeUndefined();
    expect(telemetry.captureEvent).not.toHaveBeenCalled();
  });
});
