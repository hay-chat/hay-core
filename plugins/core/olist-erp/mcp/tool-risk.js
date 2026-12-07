/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Reads run freely; the two writes change no money, stock or tax record.
 * tests/tool-risk.test.js keeps the list complete.
 */
module.exports = {
  read: [
    "olisterp_find_customer_orders",
    "olisterp_get_order",
    "olisterp_get_invoice",
    "olisterp_search_products",
    "olisterp_find_contact",
  ],
  write: {
    // Appends to the order's internal notes (and may add a marker): nothing the
    // customer sees, nothing that moves stock or money.
    olisterp_add_order_note: "note",
    // Changes the customer's own email, phones or address on their ERP contact.
    olisterp_update_contact: "customer_update",
  },
  // Return a customer's order history or registration: core runs them only for
  // a verified customer, and they return only that customer's records.
  customerData: ["olisterp_find_customer_orders", "olisterp_find_contact"],
};
