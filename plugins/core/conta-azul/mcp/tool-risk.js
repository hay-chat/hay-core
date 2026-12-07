/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * risky writes for approval. tests/tool-risk.test.js keeps the list complete.
 *
 * Every tool only reads: nothing here creates, changes or cancels a sale, a
 * charge or a customer record.
 */
module.exports = {
  read: [
    "conta_azul_find_customer",
    "conta_azul_list_customer_sales",
    "conta_azul_get_sale",
    "conta_azul_list_customer_charges",
    "conta_azul_search_catalog",
  ],
  write: {},
  // Return a customer's profile, sales history or charges: core runs them only
  // for a verified customer, and they return only that customer's records.
  customerData: ["conta_azul_find_customer", "conta_azul_list_customer_sales", "conta_azul_list_customer_charges"],
};
