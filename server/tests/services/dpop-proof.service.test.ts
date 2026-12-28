import { describe, it, expect, jest, beforeAll, afterAll, beforeEach } from "@jest/globals";

jest.mock("@server/config/env", () => ({ config: { domain: { api: "api.hay.chat:443" } } }));
jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
const mockRepo = {
  findById: jest.fn<(id: string) => Promise<unknown>>(),
  findByIdWithoutRelations: jest.fn<(id: string) => Promise<unknown>>(),
};
jest.mock("@server/repositories/conversation.repository", () => ({
  conversationRepository: mockRepo,
}));
jest.mock("@server/services/dpop-cache.service", () => ({ dpopCacheService: {} }));

import {
  proofClaimsError,
  publicConversationProofTarget,
  socketIdentifyProofTarget,
  verifyDPoPForRequest,
} from "@server/services/webchat/dpop-proof.service";

const NOW = 1_800_000_000;
const target = publicConversationProofTarget("sendMessage", "chat.selfhosted.test:8443");
const claims = {
  htm: "POST",
  htu: "https://api.hay.chat/v1/publicConversations.sendMessage",
  iat: NOW,
  jti: "jti-1",
};

describe("proofClaimsError", () => {
  it.each([
    ["the API domain", claims.htu],
    ["the request's host", "https://chat.selfhosted.test:8443/v1/publicConversations.sendMessage"],
  ])("accepts a proof signed for %s", (_name, htu) => {
    expect(proofClaimsError({ ...claims, htu }, target, NOW)).toBeNull();
  });

  it.each([
    ["another procedure", "https://api.hay.chat/v1/publicConversations.getMessages"],
    ["another host", "https://elsewhere.test/v1/publicConversations.sendMessage"],
    ["another scheme", "wss://api.hay.chat/v1/publicConversations.sendMessage"],
    ["no url at all", undefined],
  ])("refuses a proof signed for %s", (_name, htu) => {
    expect(proofClaimsError({ ...claims, htu }, target, NOW)).toBe("URL mismatch");
  });

  it("refuses another method", () => {
    expect(proofClaimsError({ ...claims, htm: "GET" }, target, NOW)).toBe("HTTP method mismatch");
  });

  it.each([[undefined], ["1800000000"], [Number.NaN]])("refuses an iat of %p", (iat) => {
    expect(proofClaimsError({ ...claims, iat }, target, NOW)).toBe("Missing issued-at time");
  });

  it("refuses a proof outside the time window", () => {
    expect(proofClaimsError({ ...claims, iat: NOW - 121 }, target, NOW)).toBe(
      "Token outside time window",
    );
  });

  it.each([[undefined], [""], [7], ["x".repeat(129)]])("refuses a jti of %p", (jti) => {
    expect(proofClaimsError({ ...claims, jti }, target, NOW)).toBe("Invalid JTI");
  });

  it("binds a socket identify to GET /ws over a socket scheme", () => {
    const socket = socketIdentifyProofTarget(undefined);
    const identify = { ...claims, htm: "GET", htu: "wss://api.hay.chat/ws" };
    expect(proofClaimsError(identify, socket, NOW)).toBeNull();
    expect(proofClaimsError(claims, socket, NOW)).toBe("HTTP method mismatch");
  });
});

describe("verifyDPoPForRequest lookup", () => {
  const RealFunction = global.Function;
  const decodePart = (proof: string, index: number): Record<string, unknown> => {
    if (proof.split(".").length !== 3) throw new Error("Invalid JWT");
    return JSON.parse(Buffer.from(proof.split(".")[index], "base64url").toString());
  };
  // Jest cannot run the verifier's dynamic import, so it is handed a stand-in for jose.
  const jose = {
    decodeProtectedHeader: (proof: string) => decodePart(proof, 0),
    decodeJwt: (proof: string) => decodePart(proof, 1),
  };
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty: "EC" } };
  const proofWith = (overrides: object) =>
    `${encode({ ...header, ...overrides })}.${encode({})}.sig`;
  const verify = (proof: string) =>
    verifyDPoPForRequest("22222222-2222-4222-8222-222222222222", proof, target);

  beforeAll(() => {
    global.Function = function () {
      return async () => jose;
    } as unknown as FunctionConstructor;
  });
  afterAll(() => {
    global.Function = RealFunction;
  });
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ["is not a JWT", "garbage"],
    ["has the wrong type", proofWith({ typ: "JWT" })],
    ["has the wrong algorithm", proofWith({ alg: "HS256" })],
    ["carries no key", proofWith({ jwk: undefined })],
  ])("reads nothing from the database when the proof %s", async (_name, proof) => {
    await expect(verify(proof)).resolves.toMatchObject({ success: false });

    expect(mockRepo.findById).not.toHaveBeenCalled();
    expect(mockRepo.findByIdWithoutRelations).not.toHaveBeenCalled();
  });

  it("loads only the conversation row for a well-formed proof", async () => {
    mockRepo.findByIdWithoutRelations.mockResolvedValue(null);

    await expect(verify(proofWith({}))).resolves.toEqual({
      success: false,
      error: "Conversation not found",
    });

    expect(mockRepo.findByIdWithoutRelations).toHaveBeenCalledTimes(1);
    expect(mockRepo.findById).not.toHaveBeenCalled();
  });
});

describe("dpop proof runtime dependency", () => {
  // The verifier loads this package through a dynamic import that typecheck cannot see.
  it("keeps the JWT library installed", () => {
    expect(() => require.resolve("jose")).not.toThrow();
  });
});
