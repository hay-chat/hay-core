import { describe, it, expect } from "@jest/globals";
import { sanitizeContent } from "@server/utils/sanitize";

describe("sanitizeContent", () => {
  it.each([
    ["a  \nb\t \r\n  \n\nc", "a\nb\n\n\nc"],
    [
      "  # Title \t\n\n\n\n- item\u00a0\u2003\n    code  here   ",
      "# Title\n\n- item\n    code  here",
    ],
    ["a\u0000b\u0007c \r\nd\r", "abc\nd"],
    ["one\n   \n\t\ntwo \n", "one\n\n\ntwo"],
    ["   ", ""],
  ])("cleans %j", (input, expected) => {
    expect(sanitizeContent(input)).toBe(expected);
  });

  it("handles a long run of whitespace quickly", () => {
    const content = `a${" ".repeat(40_000)}x`;
    const start = performance.now();
    const result = sanitizeContent(content);
    expect(performance.now() - start).toBeLessThan(500);
    expect(result).toBe(content);
  });
});
