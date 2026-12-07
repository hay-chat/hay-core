/**
 * Opt-out, opt-in and help keywords, as Twilio handles them
 * (https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out):
 *
 *   - Twilio answers these keywords itself (confirmation / help text) and,
 *     after an opt-out, refuses further messages to that number with error
 *     21610 until the person texts an opt-in keyword.
 *   - With Advanced Opt-Out, the webhook request carries `OptOutType`
 *     (STOP, START or HELP), which also covers the merchant's own keywords
 *     (e.g. Portuguese ones such as "PARAR").
 *   - Matching is case-insensitive.
 *
 * Keywords are never forwarded as customer text: Twilio has already replied,
 * and an AI answer on top would be a second, unwanted message.
 */

export type KeywordKind = "opt_out" | "opt_in" | "help";

/** Twilio's default English opt-out keywords for long codes. */
const OPT_OUT = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"]);
/** START and UNSTOP are reserved; YES is a common default (not for US toll-free). */
const OPT_IN = new Set(["START", "UNSTOP", "YES"]);
const HELP = new Set(["HELP", "INFO"]);

/**
 * The keyword a message is, or null for ordinary text. `OptOutType` (sent with
 * Advanced Opt-Out) wins; otherwise the whole body, trimmed, must be one of the
 * default keywords ("stop" is a keyword, "please stop the order" is not).
 */
export function keywordKind(body: string, optOutType: string | undefined): KeywordKind | null {
  switch (optOutType?.trim().toUpperCase()) {
    case "STOP":
      return "opt_out";
    case "START":
      return "opt_in";
    case "HELP":
      return "help";
  }
  const word = body.trim().toUpperCase();
  if (OPT_OUT.has(word)) return "opt_out";
  if (OPT_IN.has(word)) return "opt_in";
  if (HELP.has(word)) return "help";
  return null;
}
