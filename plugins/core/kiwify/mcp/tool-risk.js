/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * money moves for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["kiwify_find_sales", "kiwify_get_sale", "kiwify_get_subscription", "kiwify_list_products"],
  write: {
    // Returns the whole sale to the buyer and removes their access: irreversible.
    kiwify_refund_sale: "refund",
  },
  // A buyer's purchase history: core runs these only for a verified buyer, and
  // the tools search only that buyer's email/phone. kiwify_get_sale and
  // kiwify_refund_sale check the buyer against the sale themselves.
  customerData: ["kiwify_find_sales", "kiwify_get_subscription"],
};
