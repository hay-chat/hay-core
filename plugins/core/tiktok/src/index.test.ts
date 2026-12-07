import { afterEach, describe, expect, it, vi } from "vitest";
import type { HayAuthRuntimeAPI } from "@hay/plugin-sdk/types";
import plugin from "./index.js";
import { TIKTOK_CODE } from "./tiktok-client.js";
import { logger, tiktokResponse } from "./test/helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

type Definition = ReturnType<typeof plugin>;
type ConnectedCtx = Parameters<NonNullable<Definition["onConnected"]>>[0];
type ValidateCtx = Parameters<NonNullable<Definition["onValidateAuth"]>>[0];

function definition(): Definition {
  return plugin({ logger } as Parameters<typeof plugin>[0]);
}

function runtimeCtx(credentials: Record<string, unknown> | null) {
  const auth: HayAuthRuntimeAPI = {
    get: () => (credentials ? { methodId: "tiktok-oauth", credentials } : null),
  };
  return { org: { id: "org-1" }, auth, logger, config: { getOptional: () => undefined } };
}

const account = {
  code: 0,
  data: {
    username: "acme",
    display_name: "Acme Store",
    profile_image: "https://p16.example/acme.jpeg",
    is_business_account: true,
    has_advanced_access: false,
  },
};

describe("onInitialize", () => {
  type InitCtx = Parameters<NonNullable<Definition["onInitialize"]>>[0];

  function initialize() {
    const register = {
      config: vi.fn(),
      auth: { oauth2: vi.fn(), apiKey: vi.fn() },
      webhookRouting: vi.fn(),
      route: vi.fn(),
    };
    const config = { field: (name: string) => ({ name }) };
    definition().onInitialize?.({ register, config, logger } as unknown as InitCtx);
    return register;
  }

  it("declares TikTok's departures from OAuth 2.0", () => {
    expect(initialize().auth.oauth2).toHaveBeenCalledWith(
      expect.objectContaining({
        authorizationUrl: "https://www.tiktok.com/v2/auth/authorize/",
        tokenUrl: "https://business-api.tiktok.com/open_api/v1.3/tt_user/oauth2/token/",
        refreshTokenUrl:
          "https://business-api.tiktok.com/open_api/v1.3/tt_user/oauth2/refresh_token/",
        clientIdParam: "client_key",
        redirectUriTrailingSlash: true,
        tokenRequestFormat: "json",
        codeParam: "auth_code",
        tokenResponse: { dataPath: "data", errorCodePath: "code" },
        scopeSeparator: ",",
      }),
    );
  });

  it("declares the shared webhook: signed with the app secret, routed by the account's open_id", () => {
    const register = initialize();

    expect(register.webhookRouting).toHaveBeenCalledWith({
      signature: {
        header: "tiktok-signature",
        format: "sha256-hmac-timestamped",
        signatureKey: "s",
        secretEnv: "TIKTOK_CLIENT_SECRET",
      },
      routeKeyPath: { itemsPath: ".", keyPath: "user_openid" },
      dedupe: { source: "raw-body", windowSeconds: 86400 },
      ack: "after-forward",
    });
    expect(register.route).toHaveBeenCalledWith(
      "POST",
      "/webhook",
      { public: true },
      expect.any(Function),
    );
  });
});

describe("onConnected", () => {
  it("routes webhooks by the account's open_id and keeps it in the credentials", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => tiktokResponse(account)));
    const ctx = runtimeCtx({ accessToken: "token-1", open_id: "biz-1" });

    await expect(definition().onConnected?.(ctx as unknown as ConnectedCtx)).resolves.toEqual({
      routingKeys: ["biz-1"],
      account: { label: "@acme", avatarUrl: "https://p16.example/acme.jpeg" },
      credentials: { businessId: "biz-1" },
    });
  });

  it("still connects when the profile lookup fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => tiktokResponse({ code: TIKTOK_CODE.SYSTEM_ERROR })));
    const ctx = runtimeCtx({ accessToken: "token-1", open_id: "biz-1" });

    await expect(definition().onConnected?.(ctx as unknown as ConnectedCtx)).resolves.toEqual({
      routingKeys: ["biz-1"],
      account: undefined,
      credentials: { businessId: "biz-1" },
    });
  });

  it("returns no routing key when the token response carried no open_id", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const ctx = runtimeCtx({ accessToken: "token-1" });

    await expect(definition().onConnected?.(ctx as unknown as ConnectedCtx)).resolves.toEqual({
      routingKeys: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("onValidateAuth", () => {
  const validate = (credentials: Record<string, unknown> | null) =>
    definition().onValidateAuth?.(runtimeCtx(credentials) as unknown as ValidateCtx);

  it("accepts a verified business account", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => tiktokResponse(account)));
    await expect(validate({ accessToken: "token-1", businessId: "biz-1" })).resolves.toBe(true);
  });

  it("passes before the account is connected", async () => {
    await expect(validate({})).resolves.toBe(true);
  });

  it("fails without any auth state", async () => {
    await expect(validate(null)).rejects.toThrow("No authentication configured");
  });

  it("explains that a general account cannot use business messaging", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        tiktokResponse({
          code: 0,
          data: { username: "someone", is_business_account: false, has_advanced_access: false },
        }),
      ),
    );
    await expect(validate({ accessToken: "token-1", businessId: "biz-1" })).rejects.toThrow(
      /can't use business messaging yet/,
    );
  });

  it("explains the regional restriction when TikTok denies permission", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => tiktokResponse({ code: TIKTOK_CODE.NO_PERMISSION })));
    await expect(validate({ accessToken: "token-1", businessId: "biz-1" })).rejects.toThrow(
      /European Economic Area, Switzerland or the UK/,
    );
  });

  it("asks to reconnect when TikTok rejects the token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tiktokResponse({ code: TIKTOK_CODE.INVALID_ACCESS_TOKEN })),
    );
    await expect(validate({ accessToken: "expired", businessId: "biz-1" })).rejects.toThrow(
      "Connect TikTok again",
    );
  });

  it("does not fail the connection while TikTok is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNRESET");
      }),
    );
    await expect(validate({ accessToken: "token-1", businessId: "biz-1" })).resolves.toBe(true);
  });
});
