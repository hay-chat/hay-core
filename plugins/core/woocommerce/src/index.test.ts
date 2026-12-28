/**
 * The runtime start path only talks to an https:// store address.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import plugin from "./index";
import { bulkSync } from "./catalog.js";

vi.mock("./catalog.js", () => ({
  bulkSync: vi.fn(async () => {}),
  createWooGet: vi.fn(() => vi.fn()),
}));

type Definition = {
  onStart: (ctx: unknown) => Promise<void>;
  onDisable: (ctx: unknown) => Promise<void>;
};

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const definition = (plugin as unknown as (ctx: unknown) => Definition)({ logger: silent });
const org = { id: "org-1" };

async function start(siteUrl: string) {
  const logger = { ...silent, warn: vi.fn() };
  const startLocalStdio = vi.fn(async () => {});
  const values: Record<string, unknown> = { siteUrl, consumerKey: "ck", consumerSecret: "cs" };
  await definition.onStart({
    org,
    config: { getOptional: (key: string) => values[key] },
    logger,
    mcp: { startLocalStdio },
    productSource: {},
  });
  return { startLocalStdio, warn: logger.warn };
}

afterEach(async () => {
  await definition.onDisable({ org, logger: silent });
  vi.clearAllMocks();
});

describe("onStart", () => {
  it.each(["http://user:pw@shop.test", "shop.test"])(
    "starts neither the MCP server nor the catalog sync for a non-https site URL",
    async (siteUrl) => {
      const { startLocalStdio, warn } = await start(siteUrl);
      expect(startLocalStdio).not.toHaveBeenCalled();
      expect(bulkSync).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).toMatch(/Site URL/);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("shop.test");
    },
  );

  it("starts the MCP server and the catalog sync for an https site URL", async () => {
    const { startLocalStdio, warn } = await start("https://shop.test");
    expect(startLocalStdio).toHaveBeenCalledTimes(1);
    expect(bulkSync).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
