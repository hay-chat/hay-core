import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Hebrew is complete: every file and key English has, with the same
// placeholders, so no page falls back to English halfway through.
const LOCALES = join(__dirname, "..", "i18n/locales");

function flatten(value: unknown, path = "", out: Record<string, string> = {}) {
  if (typeof value === "string") out[path] = value;
  else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, path ? `${path}.${key}` : key, out);
    }
  }
  return out;
}

const load = (locale: string, file: string) =>
  flatten(JSON.parse(readFileSync(join(LOCALES, locale, file), "utf8")));

/** Named placeholders, literals such as {'@'}, HTML tags and linked messages. */
const tokens = (message: string) =>
  (message.match(/\{[^{}]*\}|<\/?[a-zA-Z][^>]*>|@:[\w.]+/g) ?? []).sort();

const files = readdirSync(join(LOCALES, "en"));

describe("Hebrew dashboard locale", () => {
  it("has the same files as English", () => {
    expect(readdirSync(join(LOCALES, "he")).sort()).toEqual([...files].sort());
  });

  it.each(files)("%s has exactly the keys English has", (file) => {
    expect(Object.keys(load("he", file)).sort()).toEqual(Object.keys(load("en", file)).sort());
  });

  it.each(files)("%s keeps every placeholder and plural form", (file) => {
    const en = load("en", file);
    const he = load("he", file);
    // A form shown for exactly one may spell the number out ("מסמך אחד").
    const countLike = ["{count}", "{n}", "{success}"];
    for (const [key, message] of Object.entries(en)) {
      const hebrew = he[key] ?? "";
      expect(hebrew.split(" | ").length, key).toBe(message.split(" | ").length);
      const expected = tokens(message);
      const actual = tokens(hebrew);
      expect(
        actual.filter((token) => !expected.includes(token)),
        key,
      ).toEqual([]);
      expect(
        expected.filter((token) => !actual.includes(token) && !countLike.includes(token)),
        key,
      ).toEqual([]);
    }
  });

  it("never shortens the product name to a bare Hay", () => {
    for (const file of files) {
      const en = load("en", file);
      for (const [key, message] of Object.entries(load("he", file))) {
        if (/\bHay\b(?!\.chat)/.test(en[key] ?? "")) continue;
        expect(message, `${file}: ${key}`).not.toMatch(/\bHay\b(?!\.chat)/);
      }
    }
  });
});
