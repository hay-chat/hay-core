import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { AUTHORIZATION_URL, TOKEN_URL } from "./connection.js";

type Definition = ReturnType<typeof plugin>;
type InitCtx = Parameters<NonNullable<Definition["onInitialize"]>>[0];

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

function initialize() {
  const register = {
    config: vi.fn(),
    auth: { oauth2: vi.fn(), apiKey: vi.fn() },
    route: vi.fn(),
  };
  const config = { field: (name: string) => ({ name }) };
  plugin({ logger } as unknown as Parameters<typeof plugin>[0]).onInitialize?.({
    register,
    config,
    logger,
  } as unknown as InitCtx);
  return register;
}

describe("onInitialize", () => {
  it("declares Zoho's OAuth with the accounts server read from the callback", () => {
    const register = initialize();

    expect(register.auth.oauth2).toHaveBeenCalledTimes(1);
    expect(register.auth.oauth2).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "zoho-desk-oauth",
        authorizationUrl: AUTHORIZATION_URL,
        tokenUrl: TOKEN_URL,
        scopeSeparator: ",",
        authorizationParams: { access_type: "offline", prompt: "consent" },
        // Accounts outside the US exchange and refresh on their own accounts server.
        tokenHostFromCallbackParam: "accounts-server",
        clientId: { name: "clientId" },
        clientSecret: { name: "clientSecret" },
      }),
    );
  });
});
