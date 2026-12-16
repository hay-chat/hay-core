/**
 * The colour of an email says what kind of email it is. A template names its
 * hue in a comment at the top, e.g. `<!-- hue: apricot -->`; base.mjml uses the
 * four shades. Values are the brand pastels (hay-website DESIGN.md), with the
 * text shade darkened where the brand one is under 4.5:1 on its wash.
 */
const HUES = {
  /** Account and security. */
  periwinkle: { bloom: "#CFD6FF", wash: "#EEF0FF", deep: "#8F9CFF", ink: "#3341C9" },
  /** The team and live alerts. */
  apricot: { bloom: "#FFE6CC", wash: "#FFF4EA", deep: "#FFB37A", ink: "#9A4D00" },
  /** Reports and personal data. */
  lilac: { bloom: "#E4DCFF", wash: "#F3EFFF", deep: "#B6A3F2", ink: "#5E43BD" },
  /** Deleting or closing something. */
  blush: { bloom: "#F8DBE8", wash: "#FCF0F5", deep: "#E58FB6", ink: "#A63367" },
  /** No colour: mail that carries a store's brand, or says goodbye. */
  plain: { bloom: "#F1F5F9", wash: "#F1F5F9", deep: "#94A3B8", ink: "#334155" },
} as const;

export type EmailHue = (typeof HUES)[keyof typeof HUES];

/** The hue a content template asks for; plain when it names none. */
export function emailHue(contentMjml: string): EmailHue {
  const name = contentMjml.match(/<!--\s*hue:\s*(\w+)\s*-->/)?.[1];
  return name && name in HUES ? HUES[name as keyof typeof HUES] : HUES.plain;
}
