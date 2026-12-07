/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * money-moving and irreversible writes for approval. tests/tool-risk.test.js
 * keeps it complete.
 */
module.exports = {
  read: [
    "hotmart_find_purchases",
    "hotmart_get_purchase",
    "hotmart_get_subscriptions",
    "hotmart_get_course_access",
  ],
  write: {
    // Moves money back to the buyer and removes their access: held for approval.
    hotmart_request_refund: "refund",
    // Stops future charges: held for approval.
    hotmart_cancel_subscription: "cancel",
    // Can restart charges (and charge at once with charge_now): always held.
    hotmart_reactivate_subscription: "destructive",
    // Issues a new payment slip for an unpaid purchase; moves no money.
    hotmart_send_boleto: "other_write",
  },
  // A buyer's purchases, subscriptions and course progress, looked up by email:
  // core runs them only for a verified customer (lib/access.js). The one-record
  // tools (by transaction/subscriber code) check the record in the tool instead.
  customerData: ["hotmart_find_purchases", "hotmart_get_subscriptions", "hotmart_get_course_access"],
};
