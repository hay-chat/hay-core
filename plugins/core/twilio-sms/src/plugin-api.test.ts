import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginApiClient } from "./plugin-api.js";
import { fakeLogger } from "./test/fakes.js";

describe("core plugin API client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("bounds the call to core with a timeout and keeps core's error body out of the error", async () => {
    vi.stubEnv("HAY_API_URL", "http://core.test");
    vi.stubEnv("HAY_API_TOKEN", "worker-token");
    const fetchMock = vi.fn(
      async () => new Response('{"error":"bad input","input":{"content":"my card is 4111"}}', { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = await new PluginApiClient(fakeLogger())
      .mutation("messages.receive", { content: "my card is 4111" })
      .catch((e: Error) => e);

    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Plugin API call messages.receive failed: HTTP 400");
    expect((error as Error).message).not.toContain("4111");
  });
});
