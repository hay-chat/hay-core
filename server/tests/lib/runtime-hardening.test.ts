import { describe, it, expect, jest, beforeEach } from "@jest/globals";

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
const checkKeyRateLimit =
  jest.fn<
    (key: string, max: number, window: number) => Promise<{ limited: boolean; resetAt: Date }>
  >();
jest.mock("@server/services/rate-limit.service", () => ({
  rateLimitService: { checkKeyRateLimit },
  rateLimitKey: jest.requireActual<typeof import("@server/services/rate-limit.service")>(
    "@server/services/rate-limit.service",
  ).rateLimitKey,
}));

import { bodyLimitForPath, DEFAULT_BODY_LIMIT, isPublicWidgetPath } from "@server/lib/body-limits";
import {
  httpIpRateLimit,
  limitsForPath,
  rejectNonCanonicalTrpcPath,
  trpcRetryAfterMeta,
} from "@server/lib/http-rate-limit";
import { rateLimitKey } from "@server/services/rate-limit.service";
import { redisRetryDelay } from "@server/services/redis.service";

describe("bodyLimitForPath", () => {
  it("keeps ordinary routes at the 1 MB default", () => {
    expect(bodyLimitForPath("/v1/agents.update")).toBe(DEFAULT_BODY_LIMIT);
    expect(bodyLimitForPath("/v1/webhooks/email-events")).toBe(DEFAULT_BODY_LIMIT);
    expect(bodyLimitForPath("/v1/auth.updateProfile")).toBe(DEFAULT_BODY_LIMIT);
  });

  it("allows file uploads on the routes that carry base64 files", () => {
    expect(bodyLimitForPath("/v1/documents.create")).toBe("50mb");
    expect(bodyLimitForPath("/v1/conversations.uploadAttachment")).toBe("50mb");
    expect(bodyLimitForPath("/v1/organizations.uploadLogo")).toBe("50mb");
    expect(bodyLimitForPath("/v1/webchat.uploadLogo")).toBe("50mb");
    expect(bodyLimitForPath("/v1/helpCenter.uploadHeroImage")).toBe("50mb");
    expect(bodyLimitForPath("/v1/organizations.assistant.uploadAvatar")).toBe("50mb");
    expect(bodyLimitForPath("/v1/plugin-api/send-email")).toBe("50mb");
    // tRPC batch containing an upload procedure
    expect(bodyLimitForPath("/v1/agents.list,documents.update")).toBe("50mb");
  });

  it("gives the public widget and plugin routes intermediate limits", () => {
    expect(bodyLimitForPath("/v1/publicConversations.sendAttachment")).toBe("15mb");
    expect(bodyLimitForPath("/v1/publicConversations.sendMessage")).toBe(DEFAULT_BODY_LIMIT);
    expect(bodyLimitForPath("/v1/plugins/hay-plugin/webhook")).toBe("10mb");
    expect(bodyLimitForPath("/v1/plugins/hay-plugin/action")).toBe("10mb");
  });
});

describe("attachment uploads from the public widget", () => {
  it("gives the larger body limit only to an unbatched upload", () => {
    for (const path of [
      "/v1/publicConversations.create,publicConversations.sendAttachment",
      "/v1/publicConversations.sendAttachment,publicConversations.sendAttachment",
    ]) {
      expect(bodyLimitForPath(path)).toBe(DEFAULT_BODY_LIMIT);
    }
  });

  it("counts uploads against their own, lower ceiling", () => {
    expect(limitsForPath("/v1/publicConversations.sendAttachment")).toEqual([
      expect.objectContaining({ bucket: "public-attachments", max: 60 }),
    ]);
  });
});

describe("limitsForPath", () => {
  it.each([
    ["/V1/mcp", "/v1/mcp"],
    ["/OAuth/callback", "/oauth/callback"],
    ["/V1/Webchat.getPublicConfig", "/v1/webchat.getPublicConfig"],
  ])("counts %s like %s", (path, canonical) => {
    expect(limitsForPath(canonical)).toHaveLength(1);
    expect(limitsForPath(path)).toEqual(limitsForPath(canonical));
  });
});

describe("rejectNonCanonicalTrpcPath", () => {
  /** As mounted on "/v1": `path` is the rest of `originalUrl`, without the query. */
  function run(originalUrl: string) {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    const path = originalUrl.slice("/v1".length).split("?")[0];
    rejectNonCanonicalTrpcPath({ originalUrl, path } as never, res as never, next);
    return { res, next };
  }

  it.each([
    "/v1/webchat.getPublicConfig",
    "/v1/a.b,c.d?batch=1&input=%7B%7D",
    "/v1/organizations.assistant.uploadAvatar",
  ])("lets %s through", (url) => {
    const { res, next } = run(url);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each([
    "/v1/x/webchat.getPublicConfig",
    "/v1/%77ebchat.getPublicConfig",
    "/v1/publicConversations.x%2Cauth.me",
    "/V1/webchat.getPublicConfig",
    "/v1/webchat.getPublicConfig/",
    "/v1/a.b,",
    "/v1/",
  ])("answers 404 for %s", (url) => {
    const { res, next } = run(url);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("isPublicWidgetPath", () => {
  it("opens only paths where every procedure is public", () => {
    expect(isPublicWidgetPath("/v1/publicConversations.sendMessage")).toBe(true);
    expect(isPublicWidgetPath("/v1/webchat.getAvailability")).toBe(true);
    expect(isPublicWidgetPath("/v1/webchat.getSettings")).toBe(false);
    expect(isPublicWidgetPath("/v1/publicConversations.create,webchat.getPublicConfig")).toBe(true);
    expect(isPublicWidgetPath("/v1/publicConversations.create,auth.me")).toBe(false);
    expect(isPublicWidgetPath("/v1/webchat.getPublicConfigX")).toBe(false);
    expect(isPublicWidgetPath("/v1/publicConversationsX.a")).toBe(false);
  });
});

describe("trpcRetryAfterMeta", () => {
  it("adds Retry-After only when a request was refused as unavailable", () => {
    expect(trpcRetryAfterMeta({ errors: [{ code: "SERVICE_UNAVAILABLE" }] })).toEqual({
      headers: { "Retry-After": "30" },
    });
    expect(trpcRetryAfterMeta({ errors: [{ code: "UNAUTHORIZED" }] })).toEqual({});
    expect(trpcRetryAfterMeta({ errors: [] })).toEqual({});
  });
});

describe("httpIpRateLimit", () => {
  function run(path: string, method = "POST", ip = "203.0.113.7") {
    const res = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) {
        this.headers[name] = value;
      },
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json: jest.fn(),
    };
    const next = jest.fn();
    return httpIpRateLimit({ path, method, ip } as never, res as never, next).then(() => ({
      res,
      next,
    }));
  }

  beforeEach(() => {
    checkKeyRateLimit.mockReset();
  });

  it("counts MCP and its sign-in per client IP", async () => {
    checkKeyRateLimit.mockResolvedValue({ limited: false, resetAt: new Date() });
    for (const path of ["/v1/mcp", "/v1/oauth/token", "/.well-known/oauth-protected-resource"]) {
      await run(path);
    }
    expect(checkKeyRateLimit.mock.calls.map((call) => call[0])).toEqual([
      "http:mcp:ip:203.0.113.7",
      "http:mcp-oauth:ip:203.0.113.7",
      "http:mcp-oauth:ip:203.0.113.7",
    ]);
  });

  it("counts public widget requests per client IP", async () => {
    checkKeyRateLimit.mockResolvedValue({ limited: false, resetAt: new Date() });
    const { next } = await run("/v1/publicConversations.create");
    expect(next).toHaveBeenCalled();
    expect(checkKeyRateLimit.mock.calls[0][0]).toBe("http:public-conversations:ip:203.0.113.7");
  });

  it("counts IPv6 clients by their /64", async () => {
    checkKeyRateLimit.mockResolvedValue({ limited: false, resetAt: new Date() });
    await run("/v1/publicConversations.create", "POST", "2001:db8:1:2:aaaa::1");
    expect(checkKeyRateLimit.mock.calls[0][0]).toBe(
      "http:public-conversations:ip:2001:db8:1:2::/64",
    );
  });

  it("counts token-link procedures and OAuth callbacks per client IP", async () => {
    checkKeyRateLimit.mockResolvedValue({ limited: false, resetAt: new Date() });
    await run("/v1/invitations.getInvitationByToken", "GET");
    await run("/v1/teamQuestions.answerByToken");
    await run("/oauth/callback/some-plugin", "GET");
    expect(checkKeyRateLimit.mock.calls.map((call) => call[0])).toEqual([
      "http:link-tokens:ip:203.0.113.7",
      "http:link-tokens:ip:203.0.113.7",
      "http:oauth-callback:ip:203.0.113.7",
    ]);
  });

  it("counts every limited procedure in a batched request", async () => {
    checkKeyRateLimit.mockResolvedValue({ limited: false, resetAt: new Date() });
    const { next } = await run(
      "/v1/auth.signupStatus,invitations.getInvitationByToken,teamQuestions.byToken",
      "GET",
    );
    expect(next).toHaveBeenCalled();
    expect(checkKeyRateLimit.mock.calls.map((call) => call[0])).toEqual([
      "http:link-tokens:ip:203.0.113.7",
      "http:link-tokens:ip:203.0.113.7",
    ]);
  });

  it("refuses a batch with more limited procedures than one request may carry", async () => {
    checkKeyRateLimit.mockResolvedValue({ limited: false, resetAt: new Date() });
    const batch = Array.from({ length: 21 }, () => "invitations.getInvitationByToken").join(",");
    const { res, next } = await run(`/v1/${batch}`, "GET");
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(429);
    expect(checkKeyRateLimit).not.toHaveBeenCalled();
  });

  it("answers 429 with Retry-After once the IP is over the limit", async () => {
    checkKeyRateLimit.mockResolvedValue({
      limited: true,
      resetAt: new Date(Date.now() + 30_000),
    });
    const { res, next } = await run("/v1/plugins/p/webhook");
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers["Retry-After"])).toBeGreaterThan(0);
  });

  it("counts plugin asset requests (thumbnails, public files, UI bundles) per client IP", async () => {
    checkKeyRateLimit.mockResolvedValue({ limited: false, resetAt: new Date() });
    await run("/plugins/thumbnails/some-plugin", "GET");
    await run("/plugins/public/some-plugin/logo.png", "GET");
    await run("/plugins/ui/some-plugin/ui.js", "GET");
    expect(checkKeyRateLimit.mock.calls.map((call) => call[0])).toEqual([
      "http:plugin-assets:ip:203.0.113.7",
      "http:plugin-assets:ip:203.0.113.7",
      "http:plugin-assets:ip:203.0.113.7",
    ]);
  });

  it("leaves other routes and CORS preflights alone", async () => {
    expect((await run("/v1/agents.list")).next).toHaveBeenCalled();
    expect((await run("/v1/plugins/p/x", "OPTIONS")).next).toHaveBeenCalled();
    expect(checkKeyRateLimit).not.toHaveBeenCalled();
  });
});

describe("rateLimitKey", () => {
  it("never puts the raw identifier in the Redis key", () => {
    const key = rateLimitKey("email", "Jane.Doe@Example.com");
    expect(key).toMatch(/^rate_limit:email:[0-9a-f]{64}$/);
    expect(key).not.toContain("example.com");
    expect(rateLimitKey("email", "jane.doe@example.com")).toBe(key);
  });
});

describe("redisRetryDelay", () => {
  it("keeps retrying with a capped delay instead of giving up", () => {
    expect(redisRetryDelay(1)).toBe(1000);
    expect(redisRetryDelay(11)).toBe(11000);
    expect(redisRetryDelay(500)).toBe(30000);
  });
});
