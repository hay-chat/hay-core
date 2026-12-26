import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import type { OrgLlmConfig } from "../../services/llm/provider.types";
import { PROVIDER_TIER_DEFAULTS } from "../../services/llm/tier-maps";

/**
 * Slice 5 — factory resolves the per-org bundle (DB → env → default), decrypts BYO
 * keys only inside the factory, and caches/invalidates per org.
 */

// Capture every `new OpenAI({ apiKey, baseURL })` so we can assert what the BYO key
// and baseURL resolve to without touching the network.
const openaiCtor = jest.fn();
jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation((opts: unknown) => {
    openaiCtor(opts);
    return { chat: { completions: { create: jest.fn() } }, embeddings: { create: jest.fn() } };
  }),
}));

const findById = jest.fn<(id: string) => Promise<unknown>>();
jest.mock("@server/repositories/organization.repository", () => ({
  organizationRepository: { findById: (id: string) => findById(id) },
}));

const decryptValue = jest.fn((v: string) => `decrypted:${v}`);
jest.mock("@server/lib/auth/utils/encryption", () => ({
  decryptValue: (v: string) => decryptValue(v),
}));

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

const cappedFetch = jest.fn() as unknown as typeof fetch;
const cappedPinnedFetch = jest.fn((_maxBytes: number) => cappedFetch);
jest.mock("@server/utils/capped-fetch", () => ({
  cappedPinnedFetch: (maxBytes: number) => cappedPinnedFetch(maxBytes),
}));

import {
  llmProviderFactory,
  TENANT_LLM_MAX_RESPONSE_BYTES,
} from "../../services/llm/llm-provider.factory";

function orgWithLlm(llm: OrgLlmConfig) {
  return { settings: { llm } };
}

describe("LLMProviderFactory.forOrganization", () => {
  beforeEach(() => {
    openaiCtor.mockClear();
    findById.mockReset();
    decryptValue.mockClear();
  });

  it("returns the default openai-compatible bundle when no orgId is given", async () => {
    const bundle = await llmProviderFactory.forOrganization();
    expect(bundle.chat.id).toBe("openai-compatible");
    // The hard-tier default is env-overridable (OPENAI_CHAT_MODEL / LLM_TIER_HARD), so
    // assert against the resolved provider default rather than a literal that only
    // holds on machines whose .env happens to match.
    expect(bundle.tiers).toEqual(PROVIDER_TIER_DEFAULTS["openai-compatible"]);
    expect(findById).not.toHaveBeenCalled();
  });

  it("falls back to the default bundle when the org has no llm config", async () => {
    findById.mockResolvedValue({ settings: {} });
    const bundle = await llmProviderFactory.forOrganization("org-nodll");
    expect(bundle.tiers).toEqual(PROVIDER_TIER_DEFAULTS["openai-compatible"]);
  });

  describe("organization on the included key", () => {
    const defaults = PROVIDER_TIER_DEFAULTS["openai-compatible"];
    const keyless = (tiers: OrgLlmConfig["chat"]["tiers"]) =>
      orgWithLlm({
        chat: { provider: "openai-compatible", tiers },
        embedding: { provider: "openai-compatible", model: "text-embedding-3-small" },
      });

    it("serves the default tiers when the stored models are not included ones", async () => {
      findById.mockResolvedValue(keyless({ easy: "o1", medium: "o1", hard: "o1" }));
      const bundle = await llmProviderFactory.forOrganization("org-keyless-other");
      expect(bundle.tiers).toEqual(defaults);
      expect(bundle.managed).toBe(true);
      await expect(llmProviderFactory.usesManagedDefault("org-keyless-other")).resolves.toBe(true);
    });

    it("keeps a stored choice among the included models, on the default endpoint", async () => {
      const tiers = { easy: defaults.hard, medium: defaults.hard, hard: defaults.hard };
      findById.mockResolvedValue(keyless(tiers));
      const base = await llmProviderFactory.forOrganization();
      const bundle = await llmProviderFactory.forOrganization("org-keyless-included");
      expect(bundle.tiers).toEqual(tiers);
      expect(bundle.chat).toBe(base.chat);
      expect(bundle.managed).toBe(true);
    });

    it("replaces only the tiers that are not included", async () => {
      findById.mockResolvedValue(keyless({ easy: defaults.hard, medium: "o1", hard: "gpt-4" }));
      const bundle = await llmProviderFactory.forOrganization("org-keyless-mixed");
      expect(bundle.tiers).toEqual({
        easy: defaults.hard,
        medium: defaults.medium,
        hard: defaults.hard,
      });
    });
  });

  it("builds a BYO openai-compatible provider, decrypting the key inside the factory", async () => {
    findById.mockResolvedValue(
      orgWithLlm({
        chat: {
          provider: "openai-compatible",
          apiKeyEncrypted: "enc-key",
          baseUrl: "https://api.mistral.ai/v1",
          tiers: { easy: "ministral-3b", medium: "mistral-small", hard: "mistral-large" },
        },
        embedding: { provider: "openai-compatible", model: "text-embedding-3-small" },
      }),
    );

    const bundle = await llmProviderFactory.forOrganization("org-byo");
    expect(bundle.tiers.hard).toBe("mistral-large");
    expect(decryptValue).toHaveBeenCalledWith("enc-key");
    // The decrypted key + custom baseURL reach the OpenAI client constructor.
    expect(openaiCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "decrypted:enc-key",
        baseURL: "https://api.mistral.ai/v1",
      }),
    );
  });

  it("connects to an org's base URL through the address-checking, size-capped fetch", async () => {
    findById.mockResolvedValue(
      orgWithLlm({
        chat: {
          provider: "openai-compatible",
          apiKeyEncrypted: "enc-key",
          baseUrl: "https://llm.example.com/v1",
          tiers: { easy: "e", medium: "m", hard: "h" },
        },
        embedding: { provider: "openai-compatible", model: "text-embedding-3-small" },
      }),
    );
    await llmProviderFactory.forOrganization("org-pinned");
    expect(openaiCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: "https://llm.example.com/v1",
        fetch: cappedFetch,
      }),
    );
    expect(cappedPinnedFetch).toHaveBeenCalledWith(TENANT_LLM_MAX_RESPONSE_BYTES);
    expect(TENANT_LLM_MAX_RESPONSE_BYTES).toBe(10 * 1024 * 1024);
  });

  it.each([
    ["openai-compatible", "https://llm.example.com/v1"],
    ["anthropic", "https://llm.example.com"],
    ["anthropic", undefined],
    ["gemini", undefined],
  ] as const)("never builds %s (%s) on the managed key", async (provider, baseUrl) => {
    findById.mockResolvedValue(
      orgWithLlm({
        chat: { provider, baseUrl, tiers: { easy: "e", medium: "m", hard: "h" } },
        embedding: { provider: "openai-compatible", model: "text-embedding-3-small" },
      }),
    );
    await expect(llmProviderFactory.forOrganization(`org-${provider}-nokey`)).rejects.toThrow(
      /own API key/,
    );
    expect(openaiCtor).not.toHaveBeenCalledWith(expect.objectContaining({ baseURL: baseUrl }));
  });

  it("refuses a stored non-https base URL", async () => {
    findById.mockResolvedValue(
      orgWithLlm({
        chat: {
          provider: "openai-compatible",
          apiKeyEncrypted: "enc-key",
          baseUrl: "http://llm.example.com/v1",
          tiers: { easy: "e", medium: "m", hard: "h" },
        },
        embedding: { provider: "openai-compatible", model: "text-embedding-3-small" },
      }),
    );
    await expect(llmProviderFactory.forOrganization("org-http")).rejects.toThrow(/https/);
  });

  it("caches per org and re-reads after invalidate", async () => {
    findById.mockResolvedValue({ settings: {} });
    await llmProviderFactory.forOrganization("org-cache");
    await llmProviderFactory.forOrganization("org-cache");
    expect(findById).toHaveBeenCalledTimes(1);

    llmProviderFactory.invalidate("org-cache");
    await llmProviderFactory.forOrganization("org-cache");
    expect(findById).toHaveBeenCalledTimes(2);
  });

  it("builds a dedicated Anthropic chat provider with managed (OpenAI) embeddings", async () => {
    findById.mockResolvedValue(
      orgWithLlm({
        chat: {
          provider: "anthropic",
          apiKeyEncrypted: "enc-anthropic",
          tiers: { easy: "claude-haiku-4-5", medium: "claude-sonnet-4-6", hard: "claude-opus-4-8" },
        },
        embedding: { provider: "openai-compatible", model: "text-embedding-3-small" },
      }),
    );
    const bundle = await llmProviderFactory.forOrganization("org-anthropic");
    expect(bundle.chat.id).toBe("anthropic");
    expect(bundle.chat.capabilities.systemRole).toBe("top-level");
    expect(bundle.embedding.id).toBe("openai-compatible"); // embeddings stay managed
    expect(decryptValue).toHaveBeenCalledWith("enc-anthropic");
  });

  it("builds a dedicated Gemini chat provider (managed embeddings)", async () => {
    findById.mockResolvedValue(
      orgWithLlm({
        chat: {
          provider: "gemini",
          apiKeyEncrypted: "enc-gemini",
          tiers: {
            easy: "gemini-2.5-flash-lite",
            medium: "gemini-2.5-flash",
            hard: "gemini-2.5-pro",
          },
        },
        embedding: { provider: "openai-compatible", model: "text-embedding-3-small" },
      }),
    );
    const bundle = await llmProviderFactory.forOrganization("org-gemini");
    expect(bundle.chat.id).toBe("gemini");
    expect(bundle.chat.capabilities.systemRole).toBe("top-level");
    expect(bundle.embedding.id).toBe("openai-compatible");
  });

  it("applies the mistral vendor capability profile (non-strict → validate-and-repair)", async () => {
    findById.mockResolvedValue(
      orgWithLlm({
        chat: {
          provider: "openai-compatible",
          vendor: "mistral",
          baseUrl: "https://api.mistral.ai/v1",
          apiKeyEncrypted: "enc-mistral",
          tiers: { easy: "ministral-3b", medium: "mistral-small", hard: "mistral-large" },
        },
        embedding: { provider: "openai-compatible", model: "text-embedding-3-small" },
      }),
    );
    const bundle = await llmProviderFactory.forOrganization("org-mistral");
    expect(bundle.chat.capabilities.strictJsonSchema).toBe(false);
  });
});
