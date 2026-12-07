/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold money moves for approval. tests/tool-risk.test.js keeps it complete.
 *
 * bigcommerce_cancel_order is `cancel` (held): a paid order's money is involved.
 * bigcommerce_create_refund is `refund` (held): it sends money back through the gateway.
 * bigcommerce_update_shipping_address is `customer_update`: it changes the
 * customer's own delivery details, and the tool itself only lets the verified
 * customer of record (or staff) do it.
 * bigcommerce_calculate_refund is a read: a refund quote changes nothing.
 */
module.exports = {
  read: [
    "bigcommerce_find_customer",
    "bigcommerce_list_customer_orders",
    "bigcommerce_get_order",
    "bigcommerce_search_products",
    "bigcommerce_calculate_refund",
  ],
  write: {
    bigcommerce_cancel_order: "cancel",
    bigcommerce_create_refund: "refund",
    bigcommerce_update_shipping_address: "customer_update",
  },
  // Return a customer's profile or order history: core runs them only for a
  // verified customer, and they return only that customer's records.
  customerData: ["bigcommerce_find_customer", "bigcommerce_list_customer_orders"],
};
