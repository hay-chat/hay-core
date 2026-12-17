/** Legal pages live on the website, in the dashboard's language when it exists. */
export function termsUrl(locale: string): string {
  return locale.toLowerCase().startsWith("pt")
    ? "https://hay.chat/pt/termos-de-servico/"
    : "https://hay.chat/terms-of-service/";
}

export function privacyPolicyUrl(locale: string): string {
  return locale.toLowerCase().startsWith("pt")
    ? "https://hay.chat/pt/politica-de-privacidade/"
    : "https://hay.chat/privacy-policy/";
}

/** Retention is a section of the privacy policy, not a page of its own. */
export function retentionPolicyUrl(locale: string): string {
  const section = locale.toLowerCase().startsWith("pt") ? "4-retencao" : "4-retention";
  return `${privacyPolicyUrl(locale)}#${section}`;
}
