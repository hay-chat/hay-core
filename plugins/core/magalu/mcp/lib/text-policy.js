/**
 * Checks on a ticket reply before it is posted.
 *
 * Magalu caps a message at 3,000 characters and moderates messages that
 * carry "dados sensíveis" or forbidden terms; the exact block rules are not
 * published. Contact details outside Magalu (emails, phone/WhatsApp numbers)
 * are refused here so the agent rewrites the reply instead of having it
 * blocked after the fact. Links are left to Magalu's moderation (a carrier
 * tracking link is a normal thing to send).
 *
 * @see https://developers.magalu.com/docs/apis/sac/ref/sac-v-0-seller-create-ticket-message
 * @see https://developers.magalu.com/docs/apis/faq/sac
 */

const { toolError } = require("./format");

const MESSAGE_MAX = 3000;

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
// Formatted phone numbers only, so order, protocol and tracking numbers pass:
// +55 …, (11) …, 11 98765-4321, 98765-4321.
const PHONE = /(\+\s?55[\s\d().-]{8,})|(\(\d{2}\)\s?9?\d{4}[\s-]?\d{4})|(\b\d{2}\s9?\d{4}-\d{4}\b)|(\b9\d{4}-\d{4}\b)/;
const WHATSAPP = /\b(whats\s?app|wa\.me|zap\b)/i;

/** The reply, trimmed, or a BAD_INPUT that says what to change. */
function checkReplyText(text) {
  const reply = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!reply) throw toolError("BAD_INPUT", "The reply is empty. Write the message to send.");
  if (reply.length > MESSAGE_MAX) {
    throw toolError(
      "BAD_INPUT",
      `The reply has ${reply.length} characters; Magalu accepts at most ${MESSAGE_MAX}. Shorten it.`,
    );
  }
  if (EMAIL.test(reply) || PHONE.test(reply) || WHATSAPP.test(reply)) {
    throw toolError(
      "BAD_INPUT",
      "Magalu blocks contact details outside Magalu in ticket messages (emails, phone or " +
        "WhatsApp numbers). Remove them and keep the conversation inside the ticket. Nothing was sent.",
    );
  }
  return reply;
}

module.exports = { checkReplyText, MESSAGE_MAX };
