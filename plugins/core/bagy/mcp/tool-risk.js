/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold cancellations for a person's approval. tests/tool-risk.test.js
 * keeps it complete.
 */
module.exports = {
  read: [
    "bagy_find_customer",
    "bagy_list_customer_orders",
    "bagy_get_order",
    "bagy_search_products",
  ],
  write: {
    // A paid order's money is involved: held for approval.
    bagy_cancel_order: "cancel",
  },
  // Return a customer's profile or order history: core runs them only for a
  // verified customer, and they return only that customer's records.
  customerData: ["bagy_find_customer", "bagy_list_customer_orders"],
};
