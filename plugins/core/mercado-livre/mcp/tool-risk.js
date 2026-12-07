/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps it complete.
 *
 * The two writes publish text to the buyer and move no money, so they are
 * `other_write`: they run without approval unless the org's action policy
 * holds them. Both enforce Mercado Livre's rules in code before posting (an
 * unanswered question only; a reply only in a buyer-started, unblocked
 * conversation whose latest message is the buyer's; length, characters,
 * contact data and links). An answer is public and cannot be edited; set the
 * tool to need approval if the seller wants to review answers first.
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
    mercadolivre_answer_question: "other_write",
    mercadolivre_send_message: "other_write",
  },
  customerData: ["mercadolivre_find_orders"],
};
