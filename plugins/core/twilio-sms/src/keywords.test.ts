import { describe, expect, it } from "vitest";
import { keywordKind } from "./keywords.js";
import { OptOutStore } from "./opt-outs.js";
import { CUSTOMER, fakeState } from "./test/fakes.js";

describe("keywordKind", () => {
  it.each(["STOP", "stop", " Stop ", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"])(
    "treats %j as an opt-out",
    (body) => expect(keywordKind(body, undefined)).toBe("opt_out"),
  );

  it.each(["START", "unstop", "Yes"])("treats %j as an opt-in", (body) =>
    expect(keywordKind(body, undefined)).toBe("opt_in"),
  );

  it.each(["HELP", "info"])("treats %j as a help request", (body) =>
    expect(keywordKind(body, undefined)).toBe("help"),
  );

  it("does not treat a sentence that contains a keyword as one", () => {
    expect(keywordKind("please stop my order", undefined)).toBeNull();
    expect(keywordKind("help me with my order", undefined)).toBeNull();
  });

  it("follows Twilio's OptOutType, which covers the merchant's own keywords", () => {
    expect(keywordKind("PARAR", "STOP")).toBe("opt_out");
    expect(keywordKind("VOLTAR", "START")).toBe("opt_in");
    expect(keywordKind("AJUDA", "HELP")).toBe("help");
  });
});

describe("OptOutStore", () => {
  it("records, reads and clears an opt-out", async () => {
    const { state } = fakeState();
    const store = new OptOutStore(state);
    expect(await store.isOptedOut(CUSTOMER)).toBe(false);
    await store.optOut(CUSTOMER);
    expect(await store.isOptedOut(CUSTOMER)).toBe(true);
    expect(await store.isOptedOut("+15551234567")).toBe(false);
    await store.optIn(CUSTOMER);
    expect(await store.isOptedOut(CUSTOMER)).toBe(false);
  });

  it("keeps a bounded number of keys however many numbers opt out", async () => {
    const { state, store: keys } = fakeState();
    const store = new OptOutStore(state);
    await Promise.all(
      Array.from({ length: 300 }, (_, i) => store.optOut(`+1555${String(i).padStart(7, "0")}`)),
    );
    expect(keys.size).toBeLessThanOrEqual(32);
    const all = [...keys.values()].flat() as string[];
    expect(all).toHaveLength(300);
  });

  it("does not write when nothing changes", async () => {
    const { state } = fakeState();
    const store = new OptOutStore(state);
    await store.optIn(CUSTOMER);
    expect(state.set).not.toHaveBeenCalled();
  });
});
