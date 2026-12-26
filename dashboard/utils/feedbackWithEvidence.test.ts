import { describe, expect, it } from "vitest";
import { feedbackWithEvidence } from "./feedbackWithEvidence";

describe("feedbackWithEvidence", () => {
  it("sends the typed feedback as it is when there is no evidence", () => {
    expect(feedbackWithEvidence("  Be clearer about returns  ")).toBe("Be clearer about returns");
    expect(feedbackWithEvidence("Be clearer", null)).toBe("Be clearer");
  });

  it("appends the evidence after the typed feedback", () => {
    expect(feedbackWithEvidence("Pattern: returns", "Customer wording:\n- where is it")).toBe(
      "Pattern: returns\n\nCustomer wording:\n- where is it",
    );
    expect(feedbackWithEvidence("  ", "Customer wording")).toBe("Customer wording");
  });

  it("sends nothing when both are empty", () => {
    expect(feedbackWithEvidence("   ")).toBeUndefined();
    expect(feedbackWithEvidence("", "")).toBeUndefined();
  });
});
