const askJev = jest.fn();

jest.mock("@server/services/jev/jev.service", () => ({ askJev, JEV_MAX_CHOICES: 255 }));

import type { Message } from "@server/database/entities/message.entity";
import type { Playbook } from "@server/database/entities/playbook.entity";
import { perceiveWithJev, selectPlaybookWithJev } from "../../orchestrator/jev-steps";

const customer = (content: string) => ({ type: "Customer", content }) as Message;
const bot = (content: string) => ({ type: "BotAgent", content }) as Message;
const choice = (value: string, confidence: number) => ({
  type: "choice",
  choice: value,
  confidence,
  probabilities: {},
});
const playbooks = [
  { id: "pb-returns", title: "Return an item", trigger: "Wants to return", description: "Steps" },
  { id: "pb-cancel", title: "Cancel an order", trigger: "Wants to cancel", description: null },
] as unknown as Playbook[];

beforeEach(() => askJev.mockReset());

describe("perceiveWithJev", () => {
  it("maps Jev's answers to a perception", async () => {
    askJev.mockResolvedValue({
      intent: choice("request", 0.93),
      sentiment: choice("negative", 0.8),
      language: choice("pt-PT", 0.99),
    });

    expect(await perceiveWithJev(customer("Quero cancelar a encomenda"), "c1", "org-1")).toEqual({
      intent: { label: "request", score: 0.93 },
      sentiment: { label: "negative", score: 0.8 },
      language: "pt-PT",
    });
    const { questions } = askJev.mock.calls[0][0];
    expect(Object.keys(questions.intent.criteria)).not.toContain("unknown");
    expect(questions.language.criteria.pt).toBeDefined();
    expect(Object.keys(questions.language.criteria).length).toBeLessThanOrEqual(255);
  });

  it("hands the step to the LLM when Jev is unavailable", async () => {
    askJev.mockResolvedValue(null);
    expect(await perceiveWithJev(customer("hi"))).toBeNull();
  });

  it.each([
    ["intent", { intent: 0.4, language: 0.9 }],
    ["language", { intent: 0.9, language: 0.3 }],
  ])("hands the step to the LLM when %s confidence is low", async (_name, c) => {
    askJev.mockResolvedValue({
      intent: choice("other", c.intent),
      sentiment: choice("neutral", 0.9),
      language: choice("en", c.language),
    });
    expect(await perceiveWithJev(customer("ok"))).toBeNull();
  });
});

describe("selectPlaybookWithJev", () => {
  it("returns the playbook Jev chose and sends the transcript in order", async () => {
    askJev.mockResolvedValue({ playbook: choice("pb-cancel", 0.97) });

    const result = await selectPlaybookWithJev(
      [customer("I need help with my order"), bot("Sure, what happened?"), customer("Cancel it")],
      playbooks,
      "org-1",
    );

    expect(result).toEqual({ playbook: playbooks[1] });
    const { state, questions } = askJev.mock.calls[0][0];
    expect(state).toEqual({
      earlier_messages: [
        { from: "customer", text: "I need help with my order" },
        { from: "assistant", text: "Sure, what happened?" },
      ],
      latest_customer_message: "Cancel it",
    });
    expect(Object.keys(questions.playbook.criteria)).toEqual(["none", "pb-returns", "pb-cancel"]);
    expect(questions.playbook.criteria["pb-returns"]).toBe(
      "Return an item. Use when: Wants to return. Steps",
    );
    expect(questions.playbook.criteria["pb-cancel"]).toBe(
      "Cancel an order. Use when: Wants to cancel",
    );
  });

  it("decides that no playbook fits", async () => {
    askJev.mockResolvedValue({ playbook: choice("none", 0.95) });
    expect(await selectPlaybookWithJev([customer("hi!")], playbooks)).toEqual({ playbook: null });
  });

  it("hands the step to the LLM when confidence is low or Jev is unavailable", async () => {
    askJev.mockResolvedValueOnce({ playbook: choice("pb-returns", 0.49) });
    expect(await selectPlaybookWithJev([customer("pix")], playbooks)).toBeNull();
    askJev.mockResolvedValueOnce(null);
    expect(await selectPlaybookWithJev([customer("pix")], playbooks)).toBeNull();
  });

  it("does not ask Jev with more playbooks than a choice question can hold", async () => {
    const many = Array.from({ length: 255 }, (_, i) => ({ ...playbooks[0], id: `pb-${i}` }));
    expect(await selectPlaybookWithJev([customer("hi")], many as Playbook[])).toBeNull();
    expect(askJev).not.toHaveBeenCalled();
  });

  it("does not ask Jev when there is no customer message", async () => {
    expect(await selectPlaybookWithJev([bot("Hello!")], playbooks)).toBeNull();
    expect(askJev).not.toHaveBeenCalled();
  });
});
