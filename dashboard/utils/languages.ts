// The language list is shared with the server: `@hay/languages` points at
// server/types/language.types.ts (a pure module), see nuxt.config.ts.
import { languageName as intlLanguageName } from "@hay/languages";

export { LANGUAGE_CODES, isLanguageCode } from "@hay/languages";
export type { LanguageCode } from "@hay/languages";

/**
 * Names Chrome leaves out of its trimmed language data: there `Intl.DisplayNames` returns the bare
 * code ("cr"). Safari, Firefox and Node know them all.
 */
const NAMES_CHROME_LACKS: Record<string, Record<string, string>> = {
  en: {
    aa: "Afar",
    ab: "Abkhazian",
    av: "Avaric",
    ba: "Bashkir",
    bi: "Bislama",
    bo: "Tibetan",
    ce: "Chechen",
    ch: "Chamorro",
    cr: "Cree",
    cv: "Chuvash",
    dz: "Dzongkha",
    ff: "Fula",
    fj: "Fijian",
    gv: "Manx",
    ho: "Hiri Motu",
    hz: "Herero",
    ii: "Sichuan Yi",
    ik: "Inupiaq",
    iu: "Inuktitut",
    kg: "Kongo",
    ki: "Kikuyu",
    kj: "Kuanyama",
    kl: "Kalaallisut",
    kr: "Kanuri",
    ks: "Kashmiri",
    kv: "Komi",
    kw: "Cornish",
    li: "Limburgish",
    lu: "Luba-Katanga",
    mh: "Marshallese",
    na: "Nauru",
    nd: "North Ndebele",
    ng: "Ndonga",
    nr: "South Ndebele",
    nv: "Navajo",
    oj: "Ojibwa",
    os: "Ossetic",
    rn: "Rundi",
    sc: "Sardinian",
    se: "Northern Sami",
    sg: "Sango",
    ss: "Swati",
    ty: "Tahitian",
    ve: "Venda",
    za: "Zhuang",
  },
  nl: {
    aa: "Afar",
    ab: "Abchazisch",
    av: "Avarisch",
    ba: "Basjkiers",
    bi: "Bislama",
    bo: "Tibetaans",
    ce: "Tsjetsjeens",
    ch: "Chamorro",
    cr: "Cree",
    cv: "Tsjoevasjisch",
    dz: "Dzongkha",
    ff: "Fulah",
    fj: "Fijisch",
    gv: "Manx",
    ho: "Hiri Motu",
    hz: "Herero",
    ii: "Yi",
    ik: "Inupiaq",
    iu: "Inuktitut",
    kg: "Kongo",
    ki: "Gikuyu",
    kj: "Kuanyama",
    kl: "Groenlands",
    kr: "Kanuri",
    ks: "Kasjmiri",
    kv: "Komi",
    kw: "Cornish",
    li: "Limburgs",
    lu: "Luba-Katanga",
    mh: "Marshallees",
    na: "Nauruaans",
    nd: "Noord-Ndebele",
    ng: "Ndonga",
    nr: "Zuid-Ndebele",
    nv: "Navajo",
    oj: "Ojibwa",
    os: "Ossetisch",
    rn: "Kirundi",
    sc: "Sardijns",
    se: "Noord-Samisch",
    sg: "Sango",
    ss: "Swazi",
    ty: "Tahitiaans",
    ve: "Venda",
    za: "Zhuang",
  },
  "pt-BR": {
    aa: "afar",
    ab: "abcázio",
    av: "avárico",
    ba: "bashkir",
    bi: "bislamá",
    bo: "tibetano",
    ce: "checheno",
    ch: "chamorro",
    cr: "cree",
    cv: "tchuvache",
    dz: "dzonga",
    ff: "fula",
    fj: "fijiano",
    gv: "manx",
    ho: "hiri motu",
    hz: "herero",
    ii: "sichuan yi",
    ik: "inupiaque",
    iu: "inuktitut",
    kg: "congolês",
    ki: "quicuio",
    kj: "cuanhama",
    kl: "groenlandês",
    kr: "canúri",
    ks: "caxemira",
    kv: "komi",
    kw: "córnico",
    li: "limburguês",
    lu: "luba-catanga",
    mh: "marshalês",
    na: "nauruano",
    nd: "ndebele do norte",
    ng: "dongo",
    nr: "ndebele do sul",
    nv: "navajo",
    oj: "ojibwa",
    os: "osseto",
    rn: "rundi",
    sc: "sardo",
    se: "sami setentrional",
    sg: "sango",
    ss: "suázi",
    ty: "taitiano",
    ve: "venda",
    za: "zhuang",
  },
};

/** Name of a language, written in `displayLocale`; an empty code is English, as on the server. */
export function languageName(
  code: string | null | undefined,
  displayLocale: string = "en",
): string {
  const name = intlLanguageName(code, displayLocale);
  if (!code || name !== code) return name;
  return (NAMES_CHROME_LACKS[displayLocale] ?? NAMES_CHROME_LACKS.en)[code] ?? code;
}

export interface LanguageOption {
  code: string;
  /** Name in the dashboard's current language. */
  name: string;
  /** Name in English, so "German" finds "Deutsch" whatever the UI language. */
  englishName: string;
}

/** Languages named in `displayLocale`, sorted by that name. */
export function languageOptions(codes: readonly string[], displayLocale: string): LanguageOption[] {
  const collator = new Intl.Collator(displayLocale);
  return codes
    .map((code) => ({
      code,
      name: languageName(code, displayLocale),
      englishName: languageName(code, "en"),
    }))
    .sort((a, b) => collator.compare(a.name, b.name));
}

/** Options whose localized name, English name or code contains `query` (case and accents ignored). */
export function filterLanguageOptions(options: LanguageOption[], query: string): LanguageOption[] {
  const needle = foldText(query.trim());
  if (!needle) return options;
  return options.filter((option) =>
    [option.name, option.englishName, option.code].some((text) => foldText(text).includes(needle)),
  );
}

function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}
