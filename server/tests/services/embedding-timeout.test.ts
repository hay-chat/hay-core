import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
  EMBEDDING_TIMEOUT_MS,
  OpenAICompatibleProvider,
} from "../../services/llm/openai-compatible.provider";

// The real OpenAI SDK, not the mock from tests/setup.ts: its timeout and retries are what is
// being checked.
jest.mock("openai", () => jest.requireActual("openai"));

describe("embedding requests that get no answer", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("fail within the timeout and its retries instead of waiting for the SDK's 10 minutes", async () => {
    const { OpenAI } = jest.requireActual<typeof import("openai")>("openai");
    const sdk = new OpenAI({ apiKey: "test" });
    expect([sdk.timeout, sdk.maxRetries]).toEqual([600_000, 2]);
    let attempts = 0;
    const silentFetch = ((_url: unknown, init?: RequestInit) => {
      attempts += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }) as unknown as typeof fetch;
    const provider = new OpenAICompatibleProvider({ apiKey: "test", fetch: silentFetch });

    let error: unknown;
    void provider.embed({ model: "text-embedding-3-small", input: ["hi"] }).catch((err) => {
      error = err;
    });

    await jest.advanceTimersByTimeAsync(EMBEDDING_TIMEOUT_MS - 1_000);
    expect(attempts).toBe(1);
    expect(error).toBeUndefined();

    // Three attempts plus the SDK's short waits between them.
    await jest.advanceTimersByTimeAsync(2 * EMBEDDING_TIMEOUT_MS + 30_000);
    expect(attempts).toBe(3);
    expect(String(error)).toMatch(/timed out/i);
  });
});
