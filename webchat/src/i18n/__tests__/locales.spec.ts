/// <reference types="vite/client" />
import { describe, it, expect } from "vitest";
import enUs from "../locales/en-us";

const modules = import.meta.glob<{ default: Record<string, string> }>("../locales/*.ts", {
  eager: true,
});
const locales = Object.entries(modules).map(([path, mod]) => [
  path.replace(/^.*\/(.+)\.ts$/, "$1"),
  mod.default,
]) as [string, Record<string, string>][];

describe("widget locales", () => {
  it("ships all 15 locales", () => {
    expect(locales).toHaveLength(15);
  });

  it.each(locales)("%s defines every key en-us defines", (_name, messages) => {
    expect(Object.keys(messages).sort()).toEqual(Object.keys(enUs).sort());
  });

  it.each(locales.filter(([name]) => name !== "en-us"))(
    "%s translates the user-facing defaults instead of reusing English",
    (_name, messages) => {
      for (const key of [
        "widget.defaultSubtitle",
        "error.sendFailed",
        "error.messageTooLong",
        "chat.aiDisclosure",
        "csat.defaultQuestion",
        "chat.startNew",
      ]) {
        if (key in enUs) expect(messages[key]).not.toBe((enUs as Record<string, string>)[key]);
      }
    },
  );
});

describe("resolveLocale and localeDir", () => {
  it("maps any Arabic tag to ar-sa", async () => {
    const { resolveLocale } = await import("../resolve");
    expect(resolveLocale("ar")).toBe("ar-sa");
    expect(resolveLocale("ar-EG")).toBe("ar-sa");
    expect(resolveLocale("ar-AE")).toBe("ar-sa");
  });

  it("maps any Hebrew tag to he-il, including the retired iw code", async () => {
    const { resolveLocale } = await import("../resolve");
    expect(resolveLocale("he")).toBe("he-il");
    expect(resolveLocale("he-IL")).toBe("he-il");
    expect(resolveLocale("iw")).toBe("he-il");
    expect(resolveLocale("iw-IL")).toBe("he-il");
  });

  it("is right to left for Arabic, Hebrew, Persian and Urdu only", async () => {
    const { localeDir } = await import("../resolve");
    for (const tag of ["ar-sa", "AR", "he-IL", "fa", "ur-PK"]) expect(localeDir(tag)).toBe("rtl");
    for (const tag of ["en-us", "tr-tr", "fr", "zh-cn"]) expect(localeDir(tag)).toBe("ltr");
  });
});

describe("loadTranslations (one locale chunk per visitor)", () => {
  it("loads the configured locale", async () => {
    const { loadTranslations } = await import("../index");
    expect((await loadTranslations("pt-br"))["chat.open"]).toBe("Abrir chat");
    expect((await loadTranslations("pt-PT"))["input.placeholder"]).toBe(
      (await import("../locales/pt-pt")).default["input.placeholder"],
    );
    expect((await loadTranslations("he-IL"))["chat.open"]).toBe("פתיחת הצ'אט");
  });

  it("falls back to English for an unknown locale", async () => {
    const { loadTranslations } = await import("../index");
    const original = navigator.language;
    Object.defineProperty(navigator, "language", { value: "xx-XX", configurable: true });
    expect(await loadTranslations("xx")).toBe(enUs);
    Object.defineProperty(navigator, "language", { value: original, configurable: true });
  });
});

describe("intlLocale", () => {
  it("formats Arabic dates with Western digits and the Gregorian calendar", async () => {
    const { intlLocale } = await import("../resolve");
    const date = new Date("2026-12-08T12:00:00Z");
    const text = new Intl.DateTimeFormat(intlLocale("ar-sa"), {
      day: "numeric",
      timeZone: "UTC",
    }).format(date);
    expect(text).toBe("8");
    expect(intlLocale("en-us")).toBe("en-us");
  });

  it("leaves Hebrew alone: it already uses Western digits and the Gregorian calendar", async () => {
    const { intlLocale } = await import("../resolve");
    expect(intlLocale("he-il")).toBe("he-il");
    const text = new Intl.DateTimeFormat(intlLocale("he-il"), {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date("2026-12-08T12:00:00Z"));
    expect(text).toBe("8 בדצמבר 2026");
  });
});
