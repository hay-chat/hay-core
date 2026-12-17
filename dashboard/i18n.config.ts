const arabicPlural = new Intl.PluralRules("ar");
const ARABIC_FORMS = ["zero", "one", "two", "few", "many", "other"];

export default defineI18nConfig(() => ({
  legacy: false,
  locale: "en",
  fallbackLocale: "en",
  missingWarn: process.env.NODE_ENV === "development",
  fallbackWarn: false,
  pluralRules: {
    // French treats 0 as singular ("0 document"); vue-i18n's default makes it plural.
    fr: (choice: number, choicesLength: number) =>
      choicesLength === 2 ? (Math.abs(choice) < 2 ? 0 : 1) : Math.min(choice, choicesLength - 1),
    // Arabic plurals are written with six forms: zero | one | two | few | many | other.
    ar: (choice: number, choicesLength: number) =>
      choicesLength === ARABIC_FORMS.length
        ? ARABIC_FORMS.indexOf(arabicPlural.select(choice))
        : Math.min(choice === 1 ? 0 : 1, choicesLength - 1),
  },
}));
