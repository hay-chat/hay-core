/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * All tools only read: nothing here changes an order, invoice, boleto or stock.
 * tests/tool-risk.test.js keeps the list complete.
 */
module.exports = {
  read: [
    "omie_find_customer",
    "omie_list_customer_orders",
    "omie_get_order",
    "omie_get_invoice",
    "omie_list_receivables",
    "omie_search_products",
  ],
  write: {},
  // Return a customer's registration, order history or open bills: core runs
  // them only for a verified customer, and they return only that customer's records.
  customerData: ["omie_find_customer", "omie_list_customer_orders", "omie_list_receivables"],
};
