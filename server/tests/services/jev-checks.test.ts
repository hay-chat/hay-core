const askJev = jest.fn();

jest.mock("@server/services/jev/jev.service", () => ({ askJev }));

import {
  classifySpam,
  replyClaimsNoAction,
  replyIsGrounded,
  replyServesCompany,
  shouldCloseConversation,
} from "@server/services/jev/jev-checks";

const noul = (value: number) => ({ type: "noul", noul: value });
const choice = (value: string, confidence: number) => ({
  type: "choice",
  choice: value,
  confidence,
  probabilities: {},
});
const organizationId = "org-1";

beforeEach(() => askJev.mockReset());

describe("replyClaimsNoAction", () => {
  const input = { response: "Let me check.", customerQuery: "Where is it?", organizationId };

  it("clears a reply only when an action claim is very unlikely", async () => {
    askJev.mockResolvedValueOnce({ claimsAction: noul(0.03) });
    expect(await replyClaimsNoAction(input)).toBe(true);
    askJev.mockResolvedValueOnce({ claimsAction: noul(0.2) });
    expect(await replyClaimsNoAction(input)).toBeNull();
    askJev.mockResolvedValueOnce({ claimsAction: noul(0.97) });
    expect(await replyClaimsNoAction(input)).toBeNull();
  });

  it("leaves the check to the LLM when Jev is unavailable", async () => {
    askJev.mockResolvedValue(null);
    expect(await replyClaimsNoAction(input)).toBeNull();
  });
});

describe("replyServesCompany", () => {
  const input = {
    response: "Returns are accepted within 30 days.",
    customerQuery: "What's your return policy?",
    history: "Customer: What's your return policy?",
    hasRetrievedDocuments: true,
    hasToolResults: false,
    organizationId,
  };

  it("clears a confident 'none' and carries the fact-check flag", async () => {
    askJev.mockResolvedValueOnce({ violation: choice("none", 0.97), requiresFactCheck: noul(0.9) });
    expect(await replyServesCompany(input)).toEqual({ requiresFactCheck: true });
    askJev.mockResolvedValueOnce({ violation: choice("none", 0.99), requiresFactCheck: noul(0.1) });
    expect(await replyServesCompany(input)).toEqual({ requiresFactCheck: false });
  });

  it("never decides a violation or an unsure 'none' itself", async () => {
    askJev.mockResolvedValueOnce({
      violation: choice("off_topic", 0.99),
      requiresFactCheck: noul(0.1),
    });
    expect(await replyServesCompany(input)).toBeNull();
    askJev.mockResolvedValueOnce({ violation: choice("none", 0.85), requiresFactCheck: noul(0.1) });
    expect(await replyServesCompany(input)).toBeNull();
  });
});

describe("replyIsGrounded", () => {
  const input = {
    response: "We ship to Canada.",
    customerQuery: "Do you ship to Canada?",
    sources: "[Document 1: Shipping]\nWe ship to the US and Canada.",
    organizationId,
  };

  it("returns the score only when the reply is confidently grounded", async () => {
    askJev.mockResolvedValueOnce({ grounded: noul(0.96) });
    expect(await replyIsGrounded(input)).toBe(0.96);
    askJev.mockResolvedValueOnce({ grounded: noul(0.58) });
    expect(await replyIsGrounded(input)).toBeNull();
    askJev.mockResolvedValueOnce({ grounded: noul(0.04) });
    expect(await replyIsGrounded(input)).toBeNull();
  });

  it("does not send sources that are too long for one question", async () => {
    expect(await replyIsGrounded({ ...input, sources: "x".repeat(70_000) })).toBeNull();
    expect(askJev).not.toHaveBeenCalled();
  });
});

describe("shouldCloseConversation", () => {
  const input = {
    transcript: [{ from: "customer" as const, text: "thanks, bye" }],
    detectedIntent: "close_satisfied",
    hasActivePlaybook: false,
    organizationId,
  };

  it("answers when sure either way and abstains in between", async () => {
    askJev.mockResolvedValueOnce({ shouldClose: noul(0.95) });
    expect((await shouldCloseConversation(input))?.shouldClose).toBe(true);
    askJev.mockResolvedValueOnce({ shouldClose: noul(0.05) });
    expect((await shouldCloseConversation(input))?.shouldClose).toBe(false);
    askJev.mockResolvedValueOnce({ shouldClose: noul(0.6) });
    expect(await shouldCloseConversation(input)).toBeNull();
  });
});

describe("classifySpam", () => {
  const input = {
    messages: "500 backlinks for $99",
    signals: ["link"],
    guidance: null,
    organizationId,
  };

  it("answers when sure either way and abstains in between", async () => {
    askJev.mockResolvedValueOnce({ isSpam: noul(0.98) });
    expect(await classifySpam(input)).toEqual({
      isSpam: true,
      reason: "Classifier judged this chat spam (0.98)",
    });
    askJev.mockResolvedValueOnce({ isSpam: noul(0.02) });
    expect((await classifySpam(input))?.isSpam).toBe(false);
    askJev.mockResolvedValueOnce({ isSpam: noul(0.3) });
    expect(await classifySpam(input)).toBeNull();
  });

  it("sends the owner's guidance and the signals", async () => {
    askJev.mockResolvedValue(null);
    await classifySpam({ ...input, guidance: " Wholesale enquiries are welcome " });
    expect(askJev.mock.calls[0][0].state).toEqual({
      store_owner_guidance: "Wholesale enquiries are welcome",
      why_this_chat_was_flagged: ["link"],
      visitor_messages: "500 backlinks for $99",
    });
  });
});
