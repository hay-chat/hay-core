import { describe, it, expect } from "@jest/globals";
import { stripTrailingSlashes } from "../../utils/url-path";

describe("stripTrailingSlashes", () => {
  it.each([
    ["/a//", "/a"],
    ["/a/b", "/a/b"],
    ["///", ""],
    ["", ""],
  ])("turns %p into %p", (input, expected) => {
    expect(stripTrailingSlashes(input)).toBe(expected);
  });

  it("takes linear time on a long run of slashes", () => {
    const input = `${"/".repeat(64_000)}x`;
    const started = Date.now();
    expect(stripTrailingSlashes(input)).toBe(input);
    expect(Date.now() - started).toBeLessThan(100);
  });
});
