/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold cancellations for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: [
    "vtex_get_order",
    "vtex_get_order_tracking",
    "vtex_find_customer",
    "vtex_list_customer_orders",
    "vtex_search_products",
    "vtex_check_inventory",
  ],
  write: {
    // Cancels the order and, through VTEX's payment flow, its payment: held for approval.
    vtex_cancel_order: "cancel",
    // Internal entry in the order's interaction log.
    vtex_add_order_note: "note",
  },
  // Return a customer's profile or order history: core runs them only for a
  // verified customer, and they return only that customer's records.
  customerData: ["vtex_find_customer", "vtex_list_customer_orders"],
};
