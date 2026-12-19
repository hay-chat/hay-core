import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("defineNuxtPlugin", (setup: unknown) => setup);
vi.stubGlobal("useRuntimeConfig", () => ({
  app: { baseURL: "/", buildAssetsDir: "/_nuxt/", cdnURL: "", buildId: "build-1" },
}));

const { default: plugin, CHECK_INTERVAL_MS } = await import("../plugins/outdated-build.client");

const fetchMock = vi.fn();
const callHook = vi.fn();
const latest = (id: string) => ({ ok: true, json: async () => ({ id }) });

describe("outdated build check", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("DEV", false);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    callHook.mockReset();
    (plugin as unknown as (app: unknown) => void)({ hooks: { callHook } });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  // An unhandled rejection here would fail the vitest run.
  it("keeps checking after a failed request", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fetchMock.mockResolvedValueOnce({ ok: false });
    fetchMock.mockResolvedValueOnce(latest("build-2"));

    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 2);
    expect(callHook).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(fetchMock.mock.lastCall?.[0]).toMatch(/^\/_nuxt\/builds\/latest\.json\?\d+$/);
    expect(callHook).toHaveBeenCalledWith("app:manifest:update", { id: "build-2" });
  });

  it("announces a new build once and then stops", async () => {
    fetchMock.mockResolvedValue(latest("build-2"));
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3);
    expect(callHook).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does nothing while the build is current", async () => {
    fetchMock.mockResolvedValue(latest("build-1"));
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(callHook).not.toHaveBeenCalled();
  });
});
