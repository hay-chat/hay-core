/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * risky writes for approval. tests/tool-risk.test.js keeps the list complete.
 *
 * Nothing here moves money or cancels: the note is internal, and the contact
 * update only changes the customer's own phone or address on file.
 */
module.exports = {
  read: [
    "bling_find_customer_orders",
    "bling_get_order",
    "bling_track_order",
    "bling_get_invoice",
    "bling_get_customer",
    "bling_search_products",
  ],
  write: {
    bling_add_order_note: "note",
    bling_update_customer_contact: "customer_update",
  },
  // Return a customer's profile or order history: core runs them only for a
  // verified customer, and they return only that customer's records.
  customerData: ["bling_find_customer_orders", "bling_get_customer"],
};
