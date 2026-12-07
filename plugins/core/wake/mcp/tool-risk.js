/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely and hold unknown writes for approval.
 * tests/tool-risk.test.js keeps it complete. The plugin is read-only.
 */
module.exports = {
  read: [
    "wake_get_order",
    "wake_get_order_tracking",
    "wake_find_customer",
    "wake_list_customer_orders",
    "wake_search_products",
  ],
  write: {},
  // Return a customer's profile or order history: core runs them only for a
  // verified customer, and they return only that customer's records.
  customerData: ["wake_find_customer", "wake_list_customer_orders"],
};
