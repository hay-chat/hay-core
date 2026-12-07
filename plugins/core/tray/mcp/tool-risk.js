/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold risky writes for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: [
    "tray_find_customer",
    "tray_list_customer_orders",
    "tray_get_order",
    "tray_get_order_tracking",
    "tray_search_products",
    "tray_get_product",
  ],
  write: {
    tray_cancel_order: "cancel",
    // Can move an order to a paid/shipped status: staff only, and always held
    // for a person's approval.
    tray_update_order_status: "destructive",
    tray_add_order_note: "note",
  },
  // Return a customer's profile or order history: core runs them only for a
  // verified customer, and they return only that customer's records.
  customerData: ["tray_find_customer", "tray_list_customer_orders"],
};
