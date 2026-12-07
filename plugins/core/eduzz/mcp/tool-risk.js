/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * cancellations for approval. tests/tool-risk.test.js keeps it complete.
 *
 * No refund tool: Eduzz's public API has no refund endpoint.
 */
module.exports = {
  read: [
    "eduzz_find_purchases",
    "eduzz_get_purchase",
    "eduzz_get_subscription",
    "eduzz_list_products",
  ],
  write: {
    // Stops future charges of a subscription: held for approval.
    eduzz_cancel_subscription: "cancel",
    // Sends Eduzz's change-card email to the subscriber; moves no money.
    eduzz_send_card_update_email: "other_write",
  },
  // A buyer's purchase history and subscriptions, looked up by email: core runs
  // these only for a verified buyer, and they search only that buyer's email.
  // The one-record tools check the record against the buyer in the tool.
  customerData: ["eduzz_find_purchases", "eduzz_get_subscription"],
};
