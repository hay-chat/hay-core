/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps it complete.
 *
 * mercadolivre_answer_question publishes a public, permanent answer as the
 * seller: `destructive`, so core always holds it for a person's approval, and
 * the tool itself runs only for the seller's own team (staff).
 * mercadolivre_send_message replies to the buyer in the sale's private
 * conversation and moves no money: `other_write`, and the tool itself runs
 * only for the seller's own team (staff): a sale number + public nickname is
 * no proof of being the buyer. Both enforce Mercado Livre's rules
 * in code before posting (an unanswered question only; a reply only in a
 * buyer-started, unblocked conversation whose latest message is the buyer's;
 * length, characters, contact data and links).
 *
 * mercadolivre_find_orders browses the seller's sales (buyer nicknames,
 * purchases): `customerData`, so core only runs it for a verified caller, and
 * the tool itself answers only the seller's own team.
 */
module.exports = {
  read: [
    "mercadolivre_find_orders",
    "mercadolivre_get_order",
    "mercadolivre_track_shipment",
    "mercadolivre_list_questions",
    "mercadolivre_get_question",
    "mercadolivre_get_item",
    "mercadolivre_get_claims",
    "mercadolivre_get_messages",
  ],
  write: {
    mercadolivre_answer_question: "destructive",
    mercadolivre_send_message: "other_write",
  },
  customerData: ["mercadolivre_find_orders"],
};
