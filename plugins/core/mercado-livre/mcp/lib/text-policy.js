/**
 * Checks on text the agent publishes on Mercado Livre, run before any write.
 *
 * Answers to questions (public, on the listing):
 *   - 1 to 2,000 characters.
 *   - No contact details or links: Mercado Livre moderates personal data and
 *     off-platform contact, and an answer cannot be edited afterwards.
 *
 * Post-sale messages (private, to the buyer):
 *   - At most 350 characters (or the conversation's seller_max_message_length).
 *   - ISO-8859-1 (Latin-1) characters only. Mercado Livre also accepts a list
 *     of emoticons that its docs do not spell out, so emoji are refused here
 *     rather than risk a rejected message.
 *   - No CRLF (it is rejected; plain line breaks are kept), no control
 *     characters, no `<` or `>` (incomplete tags are rejected as XSS).
 *   - No email addresses, no URL shorteners, no Mercado Pago / PayPal links and
 *     no social-network links: Mercado Livre moderates these (PERSONAL_DATA,
 *     LINK_SHORT_URL, LINK_MERCADOPAGO, ML_LINKS_PAYPAL, SOCIAL_NETWORK_LINK).
 *
 * @see https://developers.mercadolivre.com.br/pt-br/gerenciamento-perguntas-respostas
 * @see https://developers.mercadolivre.com.br/pt-br/mensagens-post-venda
 * @see https://developers.mercadolivre.com.br/pt-br/mensagens-bloqueadas
 */

const { toolError } = require("./format");

const ANSWER_MAX = 2000;
const MESSAGE_MAX = 350;

/** Typographic characters a model likes, mapped to Latin-1. */
const TYPOGRAPHY = {
  "‘": "'",
  "’": "'",
  "‚": ",",
  "“": '"',
  "”": '"',
  "–": "-",
  "—": "-",
  "…": "...",
  "•": "-",
  " ": " ",
  " ": " ",
};

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const URL_LIKE = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|net|org|br|io|me|ly|gl|co)(?:\/\S*)?\b/i;
const SHORTENERS =
  /\b(?:bit\.ly|bl\.ink|tinyurl\.com|t2m\.io|rebrand\.ly|polr|yourls|zpr\.io|cutt\.ly|is\.gd|t\.co|goo\.gl)\b/i;
const PAYMENT_LINKS = /\b(?:mercadopago\.com|mpago\.la|mpago\.li|paypal\.com|paypal\.me)\b/i;
const SOCIAL_LINKS =
  /\b(?:wa\.me|whatsapp\.com|instagram\.com|facebook\.com|fb\.com|tiktok\.com|t\.me|telegram\.me|twitter\.com|x\.com)\b/i;

function normalize(text) {
  let out = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  for (const [from, to] of Object.entries(TYPOGRAPHY)) out = out.split(from).join(to);
  return out;
}

function assertLength(text, max, what) {
  if (!text) throw toolError("BAD_INPUT", `The ${what} is empty. Write the text to send.`);
  if (text.length > max) {
    throw toolError(
      "BAD_INPUT",
      `The ${what} has ${text.length} characters; Mercado Livre allows at most ${max}. Shorten it ` +
        "and try again.",
      { details: { length: text.length, max } },
    );
  }
}

/** Normalised answer text, or BAD_INPUT naming what to change. */
function checkAnswerText(raw) {
  const text = normalize(raw);
  assertLength(text, ANSWER_MAX, "answer");
  if (EMAIL.test(text) || URL_LIKE.test(text)) {
    throw toolError(
      "BAD_INPUT",
      "Answers on Mercado Livre cannot contain emails, links or other contact details (they are " +
        "public and Mercado Livre removes them). Rewrite the answer without them.",
    );
  }
  return text;
}

/** Normalised message text, or BAD_INPUT naming what to change. */
function checkMessageText(raw, max = MESSAGE_MAX) {
  const text = normalize(raw);
  assertLength(text, Math.min(max || MESSAGE_MAX, MESSAGE_MAX), "message");
  if (/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/.test(text)) {
    throw toolError("BAD_INPUT", "Remove control characters from the message.");
  }
  const outside = [...text].find((ch) => ch.codePointAt(0) > 0xff);
  if (outside) {
    throw toolError(
      "BAD_INPUT",
      `Mercado Livre messages accept Latin-1 text only. Rewrite without "${outside}" (no emoji ` +
        "or special symbols).",
    );
  }
  if (/[<>]/.test(text)) {
    throw toolError("BAD_INPUT", "Remove '<' and '>' from the message: write plain text.");
  }
  if (EMAIL.test(text)) {
    throw toolError(
      "BAD_INPUT",
      "Mercado Livre moderates messages that share email addresses. Remove it; the buyer and " +
        "seller talk through Mercado Livre.",
    );
  }
  if (SHORTENERS.test(text) || PAYMENT_LINKS.test(text) || SOCIAL_LINKS.test(text)) {
    throw toolError(
      "BAD_INPUT",
      "Mercado Livre moderates shortened links, payment links (Mercado Pago, PayPal) and " +
        "social-network or WhatsApp links in messages. Remove the link.",
    );
  }
  return text;
}

module.exports = { checkAnswerText, checkMessageText, ANSWER_MAX, MESSAGE_MAX };
