const usesManagedDefault = jest.fn();
const emitUsage = jest.fn();

jest.mock("@server/config/env", () => ({
  config: {
    jev: {
      enabled: true,
      apiKey: "test-key",
      baseUrl: "https://jev.test",
      model: "jev-1.14.0",
      timeoutMs: 1500,
    },
  },
}));
jest.mock("@server/services/llm/llm-provider.factory", () => ({
  llmProviderFactory: { usesManagedDefault },
}));
jest.mock("@server/services/llm/usage-sink", () => ({ emitUsage }));
jest.mock("@server/lib/logger", () => {
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn() };
  return { createLogger: () => log };
});

import { config as readonlyConfig } from "@server/config/env";
import { askJev, resetJevBreaker, type JevChoiceQuestion } from "@server/services/jev/jev.service";

const config = readonlyConfig as unknown as { jev: { enabled: boolean } };

const topic: JevChoiceQuestion = {
  type: "choice",
  instructions: "Topic?",
  criteria: { order: "About an order", other: "Anything else" },
};
const request = { caller: "test", organizationId: "org-1", state: "hi", questions: { topic } };

const ok = (answers: unknown) =>
  ({
    ok: true,
    json: async () => ({
      model: "jev-1.14.0",
      answers,
      usage: { input_tokens: 300, output_tokens: 40 },
    }),
  }) as Response;
const good = { topic: { type: "choice", choice: "order", confidence: 0.9, probabilities: {} } };

describe("askJev", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
    fetchMock.mockReset();
    usesManagedDefault.mockReset().mockResolvedValue(true);
    emitUsage.mockReset();
    resetJevBreaker();
    config.jev.enabled = true;
  });

  it("returns the answers and meters the call", async () => {
    fetchMock.mockResolvedValue(ok(good));

    const answers = await askJev(request);

    expect(answers?.topic.choice).toBe("order");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://jev.test/v1/systemone");
    expect(init.headers.Authorization).toBe("Bearer test-key");
    expect(JSON.parse(init.body)).toEqual({
      model: "jev-1.14.0",
      state: "hi",
      questions: { topic },
    });
    expect(emitUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "typesafe",
        organizationId: "org-1",
        usage: expect.objectContaining({
          promptTokens: 300,
          completionTokens: 40,
          totalTokens: 340,
        }),
      }),
    );
  });

  it("does not call Jev when it is switched off", async () => {
    config.jev.enabled = false;
    expect(await askJev(request)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not call Jev for an org that is EU-only or has its own provider", async () => {
    usesManagedDefault.mockResolvedValue(false);
    expect(await askJev(request)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not call Jev when the call names no organization", async () => {
    expect(await askJev({ ...request, organizationId: undefined })).toBeNull();
    expect(usesManagedDefault).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns null when the org's settings cannot be read", async () => {
    usesManagedDefault.mockRejectedValue(new Error("db down"));
    expect(await askJev(request)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns null on an HTTP error or a timeout", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, text: async () => "slow down" });
    expect(await askJev(request)).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error("The operation was aborted due to timeout"));
    expect(await askJev(request)).toBeNull();
    expect(emitUsage).not.toHaveBeenCalled();
  });

  it("returns null when an answer is missing or names an option that was not offered", async () => {
    fetchMock.mockResolvedValueOnce(ok({}));
    expect(await askJev(request)).toBeNull();
    fetchMock.mockResolvedValueOnce(ok({ topic: { ...good.topic, choice: "billing" } }));
    expect(await askJev(request)).toBeNull();
  });

  it("skips Jev after three failures in a row, and a success resets the count", async () => {
    fetchMock.mockRejectedValue(new Error("down"));
    await askJev(request);
    await askJev(request);
    fetchMock.mockResolvedValueOnce(ok(good));
    expect(await askJev(request)).not.toBeNull();

    await askJev(request);
    await askJev(request);
    await askJev(request);
    const callsBefore = fetchMock.mock.calls.length;
    expect(await askJev(request)).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });
});
