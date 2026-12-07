/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * The five payment_provider contract tools come from the SDK: paypal_refund is
 * a `refund` (destructive, held for approval under the org's action policy),
 * the rest are reads. The dispute tool only reads. Sending an invoice bills a
 * customer for an amount the conversation chose (a customer could talk the
 * agent into a lower price), so it is `destructive`: core always holds it for
 * a person's approval while approval is on (an `other_write` would run unheld).
 * tests/tool-risk.test.js keeps it complete.
 */
const { contractToolRisk } = require("@hay/plugin-sdk/payment-provider");

const contract = contractToolRisk("paypal");

module.exports = {
  read: [...contract.read, "paypal_get_dispute"],
  write: { ...contract.write, paypal_send_invoice: "destructive" },
};
