/**
 * The runtime start path only talks to an https:// store address.
 */
import { describe, it, expect, vi } from "vitest";
import plugin from "./index";

type Factory = (ctx: unknown) => { onStart: (ctx: unknown) => Promise<void> };

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const definition = (plugin as unknown as Factory)({ logger: silent });

async function start(baseUrl: string) {
  const logger = { ...silent, warn: vi.fn() };
  const startLocalStdio = vi.fn(async () => {});
  const values: Record<string, unknown> = { baseUrl, apiToken: "tok" };
  await definition.onStart({
    org: { id: "org-1" },
    config: { getOptional: (key: string) => values[key] },
    logger,
    mcp: { startLocalStdio },
  });
  return { startLocalStdio, warn: logger.warn };
}

describe("onStart", () => {
  it.each(["http://user:pw@shop.test/rest/V1", "shop.test/rest/V1"])(
    "does not start the MCP server for a non-https base URL",
    async (baseUrl) => {
      const { startLocalStdio, warn } = await start(baseUrl);
      expect(startLocalStdio).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).toMatch(/Base URL/);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("shop.test");
    },
  );

  it("starts the MCP server for an https base URL", async () => {
    const { startLocalStdio, warn } = await start("https://shop.test/rest/V1");
    expect(startLocalStdio).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
