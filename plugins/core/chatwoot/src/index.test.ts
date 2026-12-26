/**
 * The runtime paths only build a client for an https:// Chatwoot address.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import plugin from "./index";
import { ChatwootApi } from "./chatwoot-api.js";

vi.mock("./chatwoot-api.js", () => ({
  ChatwootApi: vi.fn(),
  ChatwootApiError: class extends Error {},
}));

type Ctx = Record<string, unknown>;
type Definition = {
  onInitialize: (ctx: Ctx) => void;
  onStart: (ctx: Ctx) => Promise<void>;
  onConfigUpdate: (ctx: Ctx) => Promise<void>;
};
type Handler = (req: unknown, res: unknown) => Promise<void>;

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function load() {
  const definition = (plugin as unknown as (ctx: unknown) => Definition)({ logger: silent });
  let deliver: Handler | undefined;
  definition.onInitialize({
    register: {
      config() {},
      auth: { apiKey() {} },
      ui: { page() {} },
      route: (_method: string, path: string, ...rest: unknown[]) => {
        if (path === "/deliver") deliver = rest[rest.length - 1] as Handler;
      },
    },
  });

  /** 503 while the channel has no client; 400 (empty payload) once it has one. */
  const deliverStatus = async () => {
    let status = 0;
    const res = {
      status(code: number) {
        status = code;
        return this;
      },
      json() {},
    };
    await deliver!({ body: {} }, res);
    return status;
  };

  return { definition, deliverStatus };
}

function runtimeCtx(baseUrl: string) {
  const logger = { ...silent, warn: vi.fn() };
  const values: Ctx = { baseUrl, accountId: "1", botAccessToken: "tok", webhookSecret: "s" };
  return {
    org: { id: "org-1" },
    config: { getOptional: (key: string) => values[key] },
    logger,
  };
}

const BAD = ["http://user:pw@chat.test", "chat.test"];

function expectWarning(warn: ReturnType<typeof vi.fn>) {
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warn.mock.calls)).toMatch(/Base URL/);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("chat.test");
}

beforeEach(() => vi.clearAllMocks());

describe("onStart", () => {
  it.each(BAD)("leaves the channel disabled for a non-https base URL", async (baseUrl) => {
    const { definition, deliverStatus } = load();
    const ctx = runtimeCtx(baseUrl);
    await definition.onStart(ctx);
    expect(ChatwootApi).not.toHaveBeenCalled();
    expect(await deliverStatus()).toBe(503);
    expectWarning(ctx.logger.warn);
  });

  it("builds the client for an https base URL", async () => {
    const { definition, deliverStatus } = load();
    const ctx = runtimeCtx("https://chat.test");
    await definition.onStart(ctx);
    expect(ChatwootApi).toHaveBeenCalledTimes(1);
    expect(await deliverStatus()).toBe(400);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });
});

describe("onConfigUpdate", () => {
  it.each(BAD)("disables the channel when the base URL becomes non-https", async (baseUrl) => {
    const { definition, deliverStatus } = load();
    await definition.onStart(runtimeCtx("https://chat.test"));
    const ctx = runtimeCtx(baseUrl);
    await definition.onConfigUpdate(ctx);
    expect(ChatwootApi).toHaveBeenCalledTimes(1);
    expect(await deliverStatus()).toBe(503);
    expectWarning(ctx.logger.warn);
  });

  it("rebuilds the client for an https base URL", async () => {
    const { definition, deliverStatus } = load();
    await definition.onConfigUpdate(runtimeCtx("https://chat.test"));
    expect(ChatwootApi).toHaveBeenCalledTimes(1);
    expect(await deliverStatus()).toBe(400);
  });
});
