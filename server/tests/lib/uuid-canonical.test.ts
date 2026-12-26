import { describe, it, expect } from "@jest/globals";
import { isCanonicalUuid } from "@server/lib/validation/uuid";

const ID = "abcdef12-3456-4abc-8def-abcdef123456";

describe("isCanonicalUuid", () => {
  it("accepts the lower-case hyphenated form", () => {
    expect(isCanonicalUuid(ID)).toBe(true);
  });

  it.each([ID.toUpperCase(), `{${ID}}`, ID.replace(/-/g, ""), ` ${ID}`, `${ID}\n`, "org-1", ""])(
    "rejects %j",
    (value) => {
      expect(isCanonicalUuid(value)).toBe(false);
    },
  );
});
