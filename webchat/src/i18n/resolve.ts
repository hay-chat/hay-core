// Locale resolution without any translation data, so the loader can use it
// without pulling every locale into widget.js.

export const SUPPORTED_LOCALES = [
  "en-us",
  "pt-br",
  "pt-pt",
  "es-es",
  "de-de",
  "it-it",
  "fr-fr",
  "nl-nl",
  "pl-pl",
  "ja-jp",
  "zh-cn",
  "ko-kr",
  "tr-tr",
  "ar-sa",
  "he-il",
] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

// Map language prefixes to a default locale variant
const languageFallbacks: Record<string, Locale> = {
  en: "en-us",
  pt: "pt-br",
  es: "es-es",
  de: "de-de",
  it: "it-it",
  fr: "fr-fr",
  nl: "nl-nl",
  pl: "pl-pl",
  ja: "ja-jp",
  zh: "zh-cn",
  ko: "ko-kr",
  tr: "tr-tr",
  ar: "ar-sa",
  he: "he-il",
  // "iw" is the retired code for Hebrew that some browsers and platforms still send.
  iw: "he-il",
};

function match(value: string | undefined): Locale | null {
  if (!value) return null;
  const normalized = value.toLowerCase();
  if ((SUPPORTED_LOCALES as readonly string[]).includes(normalized)) return normalized as Locale;
  // Try language prefix match (e.g. "en" -> "en-us")
  return languageFallbacks[normalized.split("-")[0]] ?? null;
}

/** The configured locale, else the browser's, else English. */
export function resolveLocale(requested?: string): Locale {
  return match(requested) ?? match(navigator.language) ?? "en-us";
}

// Languages written right to left (Arabic, Hebrew, Persian, Urdu), by prefix,
// so a locale added later for one of them is laid out RTL without a change here.
const RTL_LANGUAGES = ["ar", "he", "fa", "ur"];

/** The text direction of a locale, for the widget root's `dir` attribute. */
export function localeDir(locale: string): "rtl" | "ltr" {
  return RTL_LANGUAGES.includes(locale.toLowerCase().split("-")[0]) ? "rtl" : "ltr";
}

/**
 * The locale to format dates and numbers with. Arabic keeps Western digits and
 * the Gregorian calendar, like the bubble times ("ar-SA" alone gives ١٧ and may
 * pick the Hijri calendar).
 */
export function intlLocale(locale: string | undefined): string | undefined {
  if (!locale) return locale;
  return locale.toLowerCase().startsWith("ar") ? `${locale}-u-nu-latn-ca-gregory` : locale;
}
