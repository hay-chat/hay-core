/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely and holds refunds for a person's approval.
 * tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["appmax_get_order", "appmax_refund_status", "appmax_find_subscriptions"],
  write: {
    // Moves money back to the customer: destructive, held for approval.
    appmax_refund_order: "refund",
  },
  // A customer's subscriptions and charge history, looked up by email: core
  // runs it only for a verified customer, and it searches only their records.
  // The one-order tools check the order against the caller in the tool.
  customerData: ["appmax_find_subscriptions"],
};
