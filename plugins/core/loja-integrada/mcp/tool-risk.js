/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold cancellations for approval. tests/tool-risk.test.js keeps it complete.
 *
 * loja_integrada_request_cancellation only flags the order for the store team
 * (status Cancelamento Solicitado) and moves no money, so it is other_write;
 * the actual cancellation is `cancel` and is held.
 */
module.exports = {
  read: [
    "loja_integrada_get_order",
    "loja_integrada_get_order_tracking",
    "loja_integrada_find_customer",
    "loja_integrada_list_customer_orders",
    "loja_integrada_search_products",
    "loja_integrada_get_product",
  ],
  write: {
    loja_integrada_cancel_order: "cancel",
    loja_integrada_request_cancellation: "other_write",
  },
  // Return a customer's profile or order history: core runs them only for a
  // verified customer, and they return only that customer's records.
  customerData: ["loja_integrada_find_customer", "loja_integrada_list_customer_orders"],
};
