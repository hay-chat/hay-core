import { describe, it, expect } from "@jest/globals";
import fs from "fs";
import path from "path";
import {
  MAX_CLOSE_MINUTES,
  WEB_INACTIVITY,
  isValidInactivityTiming,
  orgCloseMinutes,
  resolveInactivityThresholds,
} from "@server/lib/inactivity-timing";

const MIN = 60_000;
const FALLBACK = 30 * MIN;

describe("resolveInactivityThresholds", () => {
  it("uses the declared timing, with no check-in when warningMinutes is left out", () => {
    expect(
      resolveInactivityThresholds({ warningMinutes: 60, closeMinutes: 120 }, FALLBACK),
    ).toEqual({ warningMs: 60 * MIN, closeMs: 120 * MIN, silentCloseMs: 240 * MIN });
    expect(resolveInactivityThresholds({ closeMinutes: 2880 }, FALLBACK)).toEqual({
      warningMs: null,
      closeMs: 2880 * MIN,
      silentCloseMs: 5760 * MIN,
    });
  });

  it("falls back to the env interval, checking in at half, when nothing is declared", () => {
    expect(resolveInactivityThresholds(undefined, FALLBACK)).toEqual({
      warningMs: 15 * MIN,
      closeMs: 30 * MIN,
      silentCloseMs: 60 * MIN,
    });
  });
});

describe("an organization's close time", () => {
  it("replaces the channel's close and keeps its check-in when that still comes first", () => {
    expect(resolveInactivityThresholds(WEB_INACTIVITY, FALLBACK, 3 * 24 * 60)).toEqual({
      warningMs: 15 * MIN,
      closeMs: 3 * 24 * 60 * MIN,
      silentCloseMs: 6 * 24 * 60 * MIN,
    });
  });

  it("drops the check-in when the close comes before it", () => {
    expect(resolveInactivityThresholds(WEB_INACTIVITY, FALLBACK, 10).warningMs).toBeNull();
    expect(resolveInactivityThresholds(WEB_INACTIVITY, FALLBACK, 15).warningMs).toBeNull();
  });

  it("adds no check-in to a channel that has none", () => {
    expect(resolveInactivityThresholds({ closeMinutes: 2880 }, FALLBACK, 4320)).toEqual({
      warningMs: null,
      closeMs: 4320 * MIN,
      silentCloseMs: 8640 * MIN,
    });
  });

  it("also replaces the env fallback", () => {
    expect(resolveInactivityThresholds(undefined, FALLBACK, 60)).toEqual({
      warningMs: 15 * MIN,
      closeMs: 60 * MIN,
      silentCloseMs: 120 * MIN,
    });
  });

  it("is read per channel and ignored when missing or out of range", () => {
    const settings = { conversationCloseMinutes: { web: 4320, email: 4321, whatsapp: 0 } };
    expect(orgCloseMinutes(settings, "web")).toBe(4320);
    expect(orgCloseMinutes(settings, "email")).toBeUndefined();
    expect(orgCloseMinutes(settings, "whatsapp")).toBeUndefined();
    expect(orgCloseMinutes(settings, "instagram")).toBeUndefined();
    expect(orgCloseMinutes(undefined, "web")).toBeUndefined();
  });

  it("caps everything at three days", () => {
    expect(MAX_CLOSE_MINUTES).toBe(3 * 24 * 60);
  });
});

describe("isValidInactivityTiming", () => {
  it.each([
    [{ warningMinutes: 10, closeMinutes: 10 }, false],
    [{ warningMinutes: 0, closeMinutes: 10 }, false],
    [{ warningMinutes: 1.5, closeMinutes: 10 }, false],
    [{ warningMinutes: 10, closeMinutes: 3 * 24 * 60 + 1 }, false],
    [{ closeMinutes: 3 * 24 * 60 }, true],
    [{ warningMinutes: "10", closeMinutes: 20 }, false],
    [{ warningMinutes: null, closeMinutes: 20 }, false],
    [{ closeMinutes: 0 }, false],
    [null, false],
    [{ warningMinutes: 10, closeMinutes: 20 }, true],
    [{ closeMinutes: 20 }, true],
  ])("%j -> %s", (value, expected) => {
    expect(isValidInactivityTiming(value)).toBe(expected);
  });
});

describe("declared channel timing", () => {
  const pluginsDir = path.resolve(__dirname, "../../../plugins/core");
  const declared = fs
    .readdirSync(pluginsDir)
    .map((dir) => path.join(pluginsDir, dir, "package.json"))
    .filter((file) => fs.existsSync(file))
    .map((file) => JSON.parse(fs.readFileSync(file, "utf8"))["hay-plugin"])
    .filter((manifest) => manifest?.inactivity !== undefined)
    .map((manifest) => [manifest.channel as string, manifest.inactivity] as const);

  it("is valid in every core channel plugin, and webchat's is too", () => {
    expect(declared.length).toBeGreaterThan(0);
    for (const [, timing] of declared) expect(isValidInactivityTiming(timing)).toBe(true);
    expect(isValidInactivityTiming(WEB_INACTIVITY)).toBe(true);
  });

  it("closes WhatsApp with a sign-off inside Meta's 24 h reply window", () => {
    const whatsapp = declared.find(([channel]) => channel === "whatsapp")?.[1];
    expect(whatsapp?.closeMinutes).toBeLessThan(24 * 60);
  });
});
