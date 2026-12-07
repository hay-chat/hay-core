/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * The five payment_provider contract tools come from contractToolRisk:
 * pagarme_refund is a `refund` (destructive, held for approval under the org's
 * action policy), the rest are reads. pagarme_find_customer returns a
 * customer's profile and charge history, so it is customerData: core runs it
 * only for a verified customer, and it returns only that customer's records.
 * tests/tool-risk.test.js keeps it complete.
 */
const { contractToolRisk } = require("@hay/plugin-sdk/payment-provider");

const contract = contractToolRisk("pagarme");

module.exports = {
  read: [...contract.read, "pagarme_find_customer"],
  write: contract.write,
  customerData: ["pagarme_find_customer"],
};
