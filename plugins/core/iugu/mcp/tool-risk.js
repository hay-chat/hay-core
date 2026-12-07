/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 *
 * The five payment_provider contract tools come from the SDK: iugu_refund is a
 * `refund` (destructive, held for a person's approval under the org's action
 * policy), the rest are reads. Stopping a subscription is a `cancel` (held).
 * A second copy of an invoice cancels the original and moves its due date
 * without changing what is owed, and only runs for staff or the verified
 * customer of the invoice, so it is an `other_write`.
 *
 * iugu_find_customer and iugu_get_subscription return a customer's billing,
 * so they are `customerData`: core runs them only for a verified customer or
 * staff. tests/tool-risk.test.js keeps this complete.
 */
const { contractToolRisk } = require("@hay/plugin-sdk/payment-provider");

const contract = contractToolRisk("iugu");
const customerReads = ["iugu_find_customer", "iugu_get_subscription"];

module.exports = {
  read: [...contract.read, ...customerReads],
  write: {
    ...contract.write,
    iugu_cancel_subscription: "cancel",
    iugu_duplicate_invoice: "other_write",
  },
  customerData: customerReads,
};
