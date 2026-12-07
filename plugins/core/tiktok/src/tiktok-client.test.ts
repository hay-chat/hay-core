import { afterEach, describe, expect, it, vi } from "vitest";
import { TIKTOK_CODE, TikTokApiError, TikTokClient } from "./tiktok-client.js";
import { logger, tiktokResponse } from "./test/helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return handler(url, init);
    }),
  );
  return calls;
}

async function failure(run: () => Promise<unknown>): Promise<TikTokApiError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof TikTokApiError) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
}

const client = new TikTokClient(logger);

describe("TikTokClient.sendText", () => {
  it("posts a text message to the conversation with the Access-Token header", async () => {
    const calls = stubFetch(() =>
      tiktokResponse({ code: 0, data: { message: { message_id: "msg-9" } } }),
    );

    await expect(client.sendText("biz-1", "conv+1=", "Hello", "token-1")).resolves.toBe("msg-9");

    expect(calls).toHaveLength(1);
    expect(calls[0].url.href).toBe(
      "https://business-api.tiktok.com/open_api/v1.3/business/message/send/",
    );
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers).toEqual({
      "Access-Token": "token-1",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      business_id: "biz-1",
      recipient_type: "CONVERSATION",
      recipient: "conv+1=",
      message_type: "TEXT",
      text: { body: "Hello" },
    });
  });

  it("treats a confirmed send without a message id as sent, with no provider id", async () => {
    stubFetch(() => tiktokResponse({ code: 0, data: {} }));
    await expect(client.sendText("biz-1", "conv-1", "Hi", "token-1")).resolves.toBeNull();
  });

  it("gives every call a timeout signal", async () => {
    const calls = stubFetch(() =>
      tiktokResponse({ code: 0, data: { message: { message_id: "m" } } }),
    );
    await client.sendText("biz-1", "conv-1", "Hi", "token-1");
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("reports a timed-out call as unconfirmed", async () => {
    stubFetch(() => {
      throw Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      });
    });
    const error = await failure(() => client.sendText("biz-1", "conv-1", "Hi", "token-1"));
    expect(error.failure).toBe("unconfirmed");
  });

  it.each([
    ["an invalid token", TIKTOK_CODE.INVALID_ACCESS_TOKEN],
    ["a missing permission", TIKTOK_CODE.NO_PERMISSION],
    ["an unknown conversation", TIKTOK_CODE.NOT_FOUND],
    ["a closed messaging window", TIKTOK_CODE.MESSAGE_BLOCKED],
    ["a bad parameter", TIKTOK_CODE.INVALID_PARAMETER],
  ])("treats %s (HTTP 200, non-zero code) as a refusal", async (_name, code) => {
    stubFetch(() => tiktokResponse({ code, message: "refused" }));
    const error = await failure(() => client.sendText("biz-1", "conv-1", "Hi", "token-1"));
    expect(error).toMatchObject({ code, status: 200, message: "refused", requestId: "req-1" });
    expect(error.failure).toBe("refused");
  });

  it.each([
    ["TikTok's throttling code", () => tiktokResponse({ code: TIKTOK_CODE.RATE_LIMITED }), "throttled"],
    ["an HTTP 429 with no JSON body", () => new Response("", { status: 429 }), "throttled"],
    ["a TikTok system error", () => tiktokResponse({ code: TIKTOK_CODE.SYSTEM_ERROR }), "unavailable"],
    ["an HTTP 503 with no JSON body", () => new Response("upstream down", { status: 503 }), "unconfirmed"],
    ["an HTTP 4xx with no TikTok code", () => new Response("{}", { status: 404 }), "refused"],
  ])("classifies %s as %s", async (_name, respond, expected) => {
    stubFetch(respond);
    const error = await failure(() => client.sendText("biz-1", "conv-1", "Hi", "token-1"));
    expect(error.failure).toBe(expected);
  });

  it("treats a dropped connection as unconfirmed", async () => {
    stubFetch(() => {
      throw new Error("socket hang up");
    });
    const error = await failure(() => client.sendText("biz-1", "conv-1", "Hi", "token-1"));
    expect(error.status).toBe(0);
    expect(error.failure).toBe("unconfirmed");
  });

  it("treats a connection that was never made as unavailable (nothing sent)", async () => {
    stubFetch(() => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    });
    const error = await failure(() => client.sendText("biz-1", "conv-1", "Hi", "token-1"));
    expect(error.failure).toBe("unavailable");
  });
});

describe("TikTokClient.getAccount", () => {
  it("asks for the profile fields and maps them", async () => {
    const calls = stubFetch(() =>
      tiktokResponse({
        code: 0,
        data: {
          username: "acme",
          display_name: "Acme Store",
          profile_image: "https://p16.example/acme.jpeg",
          is_business_account: false,
          has_advanced_access: true,
        },
      }),
    );

    await expect(client.getAccount("biz-1", "token-1")).resolves.toEqual({
      username: "acme",
      displayName: "Acme Store",
      profileImage: "https://p16.example/acme.jpeg",
      eligible: true,
    });

    const { url, init } = calls[0];
    expect(url.origin + url.pathname).toBe(
      "https://business-api.tiktok.com/open_api/v1.3/business/get/",
    );
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ "Access-Token": "token-1" });
    expect(url.searchParams.get("business_id")).toBe("biz-1");
    expect(JSON.parse(url.searchParams.get("fields") ?? "[]")).toEqual([
      "username",
      "display_name",
      "profile_image",
      "is_business_account",
      "has_advanced_access",
    ]);
  });

  it("marks a general account as not eligible for business messaging", async () => {
    stubFetch(() =>
      tiktokResponse({
        code: 0,
        data: { username: "someone", is_business_account: false, has_advanced_access: false },
      }),
    );
    await expect(client.getAccount("biz-1", "token-1")).resolves.toMatchObject({ eligible: false });
  });

  it("surfaces an authentication failure", async () => {
    stubFetch(() => tiktokResponse({ code: TIKTOK_CODE.INVALID_ACCESS_TOKEN, message: "bad token" }));
    const error = await failure(() => client.getAccount("biz-1", "expired"));
    expect(error.code).toBe(TIKTOK_CODE.INVALID_ACCESS_TOKEN);
  });
});
