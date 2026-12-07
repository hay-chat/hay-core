/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold money moves for approval. tests/tool-risk.test.js keeps it complete.
 *
 * yampi_cancel_order is `cancel` (held): a paid order's money is involved.
 * yampi_refund_card_payment is `refund` (held): it cancels the card
 * transaction at the gateway, a full refund that cannot be undone.
 */
module.exports = {
  read: [
    "yampi_find_customer",
    "yampi_list_customer_orders",
    "yampi_get_order",
    "yampi_get_order_tracking",
    "yampi_get_payment_instructions",
    "yampi_find_abandoned_carts",
    "yampi_search_products",
    "yampi_check_stock",
  ],
  write: {
    yampi_cancel_order: "cancel",
    yampi_refund_card_payment: "refund",
    yampi_update_shipping_address: "address_change",
    yampi_add_order_note: "note",
  },
  // Return a customer's profile, order history or carts: core runs them only
  // for a verified customer, and they return only that customer's records.
  customerData: ["yampi_find_customer", "yampi_list_customer_orders", "yampi_find_abandoned_carts"],
};
