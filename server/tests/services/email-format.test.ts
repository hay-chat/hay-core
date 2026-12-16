import {
  describeRequestOrigin,
  formatEmailDate,
  formatEmailDay,
  initials,
} from "../../utils/email-format";

const at = new Date("2026-12-28T23:59:00Z");

describe("email dates", () => {
  it("are written in the language of the email", () => {
    expect(formatEmailDate(at, "en")).toBe("28 December 2026");
    expect(formatEmailDate(at, "pt")).toBe("28 de dezembro de 2026");
    expect(formatEmailDate(at, "es")).toBe("28 de diciembre de 2026");
    expect(formatEmailDate(at, "nl")).toBe("28 december 2026");
    // No French emails: the text is English, so the date is too.
    expect(formatEmailDate(at, "fr")).toBe("28 December 2026");
  });

  it("follow the organization's time zone and say which one it is", () => {
    expect(formatEmailDate(at, "en", { timeZone: "Europe/Lisbon", withTime: true })).toMatch(
      /^28 December 2026.* 23:59/,
    );
    expect(formatEmailDay(at, "en", "Asia/Tokyo")).toBe("29 Dec");
    expect(formatEmailDate(at, "en", { withTime: true })).toContain("UTC");
  });

  it("are empty for a value that is not a date", () => {
    expect(formatEmailDate("not a date", "en")).toBe("");
  });
});

describe("describeRequestOrigin", () => {
  it("names the browser, system and address", () => {
    const chrome =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
    expect(describeRequestOrigin(chrome, "81.2.69.160")).toBe("Chrome, macOS, 81.2.69.160");
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
    expect(describeRequestOrigin(iphone, null)).toBe("Safari, iPhone");
  });

  it("leaves out what is not known", () => {
    expect(describeRequestOrigin(undefined, undefined)).toBe("");
  });
});

describe("initials", () => {
  it("takes the first and last word", () => {
    expect(initials("Ana Maria Duarte")).toBe("AD");
    expect(initials("oakline")).toBe("O");
    expect(initials("  ")).toBe("");
  });
});
