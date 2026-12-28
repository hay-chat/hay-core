import { describe, it, expect } from "vitest";
import {
  matchIdentity,
  hasIdentity,
  samePhone,
  callerIdentity,
  ownsRecord,
  lookupFor,
  verifiedEmail,
  assertRecordAccess,
  CUSTOMER_META_KEY,
} from "./index.cjs";

describe("identity", () => {
  const onOrder = { emails: ["Ana@Example.com", null], phones: ["+55 (11) 98765-4321"] };

  it("matches email case-insensitively and phone ignoring formatting", () => {
    expect(matchIdentity(onOrder, { email: " ana@example.com " })).toBe("email");
    expect(matchIdentity(onOrder, { phone: "11987654321" })).toBe("phone");
    expect(matchIdentity(onOrder, { email: "x@y.z", phone: "1234" })).toBeNull();
  });

  it("matches a shorter number only when it is the end of the longer one", () => {
    expect(samePhone("+5511987654321", "(11) 98765-4321")).toBe(true);
    expect(samePhone("98765-4321", "+5511987654321")).toBe(true);
    const caller = {
      trust: "verified",
      source: "channel",
      externalId: null,
      email: null,
      phone: "+5521987654321",
    };
    expect(ownsRecord(caller, { emails: [], phones: ["+5511987654321"] })).toBe(false);
    expect(ownsRecord(caller, { emails: [], phones: ["+55 (21) 98765-4321"] })).toBe(true);
  });

  it("needs a real email or a phone with at least 8 digits", () => {
    expect(hasIdentity({})).toBe(false);
    expect(hasIdentity({ phone: "123" })).toBe(false);
    expect(hasIdentity({ phone: "98765-4321" })).toBe(true);
    expect(samePhone("", "")).toBe(false);
  });
});

describe("Brazilian mobiles stored without the ninth digit", () => {
  it.each([
    ["+55 11 98765-4321", "+55 11 8765-4321"],
    ["+55 11 98765-4321", "(11) 8765-4321"],
    ["(11) 98765-4321", "+55 11 8765-4321"],
    ["(11) 98765-4321", "(11) 8765-4321"],
    ["5511987654321", "551187654321"],
    ["+55 21 96123-4567", "21 6123-4567"],
    ["+55 31 97123-4567", "31 7123-4567"],
    ["+55 41 99123-4567", "41 9123-4567"],
    // 55 is also an area code.
    ["+55 55 98765-4321", "(55) 8765-4321"],
    ["(55) 98765-4321", "+55 55 8765-4321"],
  ])("matches %s with %s", (a, b) => {
    expect(samePhone(a, b)).toBe(true);
    expect(samePhone(b, a)).toBe(true);
  });

  it.each([
    ["another area code", "+55 11 98765-4321", "+55 21 8765-4321"],
    ["another area code, no country code", "(11) 98765-4321", "(21) 8765-4321"],
    ["no area code on the new form", "98765-4321", "(11) 8765-4321"],
    ["an inserted digit other than 9", "+55 11 88765-4321", "+55 11 8765-4321"],
    ["a landline", "+55 11 93765-4321", "+55 11 3765-4321"],
    ["another line", "+55 11 98765-4321", "+55 11 8765-4320"],
    ["another country code", "+44 11 98765-4321", "+44 11 8765-4321"],
    ["another country code on one side", "+45 61 23 45 67", "45 96123-4567"],
    ["a plus sign without country code 55", "+55 8765-4321", "(55) 98765-4321"],
    ["an area code containing 0", "10 98765-4321", "10 8765-4321"],
  ])("does not match %s", (_case, a, b) => {
    expect(samePhone(a, b)).toBe(false);
    expect(samePhone(b, a)).toBe(false);
  });
});

describe("the verified customer core sends with a tool call", () => {
  const ana = {
    trust: "verified",
    source: "channel",
    externalId: "wa:1",
    email: "ana@example.com",
    phone: "+55 11 98765-4321",
  };
  const extra = (customer: unknown) => ({ _meta: { [CUSTOMER_META_KEY]: customer } });

  it("reads missing or malformed identities as nobody", () => {
    expect(callerIdentity(undefined)).toEqual({ trust: "none" });
    expect(callerIdentity(extra("verified"))).toEqual({ trust: "none" });
    expect(callerIdentity(extra({ trust: "admin" }))).toEqual({ trust: "none" });
    expect(callerIdentity(extra({ trust: "staff", email: "x" }))).toEqual({ trust: "staff" });
    expect(callerIdentity(extra(ana))).toEqual(ana);
  });

  it("lets a verified customer see only their own records", () => {
    const id = callerIdentity(extra(ana));
    expect(ownsRecord(id, { emails: ["ANA@example.com"], phones: [] })).toBe(true);
    expect(ownsRecord(id, { emails: ["bruno@example.com"], phones: [] })).toBe(false);
    expect(ownsRecord({ trust: "none" }, { emails: ["ana@example.com"], phones: [] })).toBe(false);
    expect(ownsRecord({ trust: "staff" }, { emails: [], phones: [] })).toBe(true);
  });

  it("searches by the verified identity and refuses anyone else's", () => {
    const id = callerIdentity(extra(ana));
    expect(lookupFor(id, {})).toEqual({ email: ana.email, phone: ana.phone });
    expect(lookupFor(id, { phone: "11987654321" })).toEqual({ email: ana.email, phone: ana.phone });
    expect(() => lookupFor(id, { email: "bruno@example.com" })).toThrow(/not the verified/);
    expect(() => lookupFor({ trust: "none" }, { email: ana.email })).toThrow(/not verified/);
    expect(lookupFor({ trust: "staff" }, { email: "x@y.z" })).toEqual({ email: "x@y.z" });
  });

  it("needs an email on file for email-only lookups", () => {
    const phoneOnly = callerIdentity(extra({ ...ana, email: null }));
    expect(() => verifiedEmail(phoneOnly, undefined)).toThrow(/no email on file/);
    expect(verifiedEmail({ trust: "staff" }, "")).toBe("");
  });
});

describe("assertRecordAccess", () => {
  const onRecord = { emails: ["ana@example.com"], phones: ["+55 11 98765-4321"] };
  const reason = (run: () => void) => {
    try {
      run();
    } catch (error) {
      return (error as { details?: { reason?: string } }).details?.reason ?? String(error);
    }
    return "allowed";
  };

  it("lets staff and the verified owner through with nothing typed", () => {
    expect(reason(() => assertRecordAccess({ trust: "staff" }, onRecord, {}))).toBe("allowed");
    const owner = {
      trust: "verified",
      source: "s",
      externalId: null,
      email: "ana@example.com",
      phone: null,
    };
    expect(reason(() => assertRecordAccess(owner, onRecord))).toBe("allowed");
  });

  it("asks anyone else for the email or phone on the record", () => {
    expect(reason(() => assertRecordAccess({ trust: "none" }, onRecord, {}))).toBe(
      "IDENTITY_REQUIRED",
    );
    const other = {
      trust: "verified",
      source: "s",
      externalId: null,
      email: "eve@example.com",
      phone: null,
    };
    expect(reason(() => assertRecordAccess(other, onRecord, {}))).toBe("IDENTITY_REQUIRED");
  });

  it("accepts a typed match and refuses a mismatch without echoing the record", () => {
    expect(
      reason(() => assertRecordAccess({ trust: "none" }, onRecord, { phone: "11987654321" })),
    ).toBe("allowed");
    let message = "";
    try {
      assertRecordAccess({ trust: "none" }, onRecord, { email: "eve@example.com" });
    } catch (error) {
      message = (error as Error).message;
      expect((error as { details?: { reason?: string } }).details?.reason).toBe(
        "IDENTITY_MISMATCH",
      );
    }
    expect(message).not.toMatch(/ana@|98765/);
    expect(message).not.toBe("");
  });
});
