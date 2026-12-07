import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { phoneForWrite, cleanDomain, splitName, parseDeadline } = require("../lib/format");

describe("phoneForWrite", () => {
  it("keeps E.164 numbers and turns 00 into +", () => {
    expect(phoneForWrite("+55 (11) 98765-4321")).toBe("+5511987654321");
    expect(phoneForWrite("0044 7777 777777")).toBe("+447777777777");
  });
  it("sends a local number with its country, or asks for it", () => {
    expect(phoneForWrite("(11) 98765-4321", "br")).toEqual({
      original_phone_number: "(11) 98765-4321",
      country_code: "BR",
    });
    expect(() => phoneForWrite("98765-4321")).toThrow(/country code/);
  });
});

describe("cleanDomain", () => {
  it("reads a domain out of URLs and emails", () => {
    expect(cleanDomain("https://www.Acme.com/about?x=1")).toBe("acme.com");
    expect(cleanDomain("ana@sub.acme.co.uk")).toBe("sub.acme.co.uk");
    expect(cleanDomain(" acme.com. ")).toBe("acme.com");
    expect(cleanDomain(undefined)).toBeUndefined();
  });
  it("refuses what is not a domain", () => {
    expect(() => cleanDomain("acme")).toThrow(/website domain/);
    expect(() => cleanDomain("not a domain")).toThrow();
  });
});

describe("splitName", () => {
  it("builds Attio's personal-name object", () => {
    expect(splitName(" Ana  Maria Lima ")).toEqual({
      first_name: "Ana",
      last_name: "Maria Lima",
      full_name: "Ana  Maria Lima",
    });
    expect(splitName("Bo")).toEqual({ first_name: "Bo", last_name: "", full_name: "Bo" });
    expect(splitName("")).toBeUndefined();
  });
});

describe("parseDeadline", () => {
  const now = new Date("2026-12-07T23:30:00Z");
  it("reads relative dates in the given time zone", () => {
    // 20:30 in São Paulo on the 7th: tomorrow is the 8th there.
    expect(
      parseDeadline({ date: "tomorrow", time: "9am", timeZone: "America/Sao_Paulo" }, now),
    ).toEqual({
      deadlineAt: "2026-12-08T12:00:00.000Z",
      readAs: "2026-12-08 09:00 America/Sao_Paulo",
    });
    expect(parseDeadline({ date: "24/12/2026" }, now)).toEqual({
      deadlineAt: "2026-12-24T00:00:00.000Z",
      readAs: "2026-12-24 (UTC)",
    });
  });
  it("keeps a full ISO instant and allows no deadline", () => {
    expect(parseDeadline({ date: "2026-12-24T15:00:00+01:00" }, now).deadlineAt).toBe(
      "2026-12-24T14:00:00.000Z",
    );
    expect(parseDeadline({}, now)).toEqual({ deadlineAt: null, readAs: "no deadline" });
  });
  it("rejects unknown time zones, dates and times", () => {
    expect(() => parseDeadline({ date: "tomorrow", timeZone: "Mars/Base" }, now)).toThrow(
      /time zone/,
    );
    expect(() => parseDeadline({ date: "someday" }, now)).toThrow(/date/);
    expect(() => parseDeadline({ date: "tomorrow", time: "25:00" }, now)).toThrow(/time/);
  });
});
