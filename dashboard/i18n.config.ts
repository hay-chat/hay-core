const arabicPlural = new Intl.PluralRules("ar");
const ARABIC_FORMS = ["zero", "one", "two", "few", "many", "other"];

export default defineI18nConfig(() => ({
  legacy: false,
  locale: "en",
  fallbackLocale: "en",
  missingWarn: process.env.NODE_ENV === "development",
  fallbackWarn: false,
  // Arabic plurals are written with six forms: zero | one | two | few | many | other.
  pluralRules: {
    ar: (choice: number, choicesLength: number) =>
      choicesLength === ARABIC_FORMS.length
        ? ARABIC_FORMS.indexOf(arabicPlural.select(choice))
        : Math.min(choice === 1 ? 0 : 1, choicesLength - 1),
  },
}));
