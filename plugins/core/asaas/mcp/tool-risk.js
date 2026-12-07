/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * The five payment_provider contract tools come from the SDK: asaas_refund is
 * a `refund` (destructive, held for approval under the org's action policy),
 * the rest are reads. Creating a charge bills the customer but moves no money
 * out, so it is an `other_write`. tests/tool-risk.test.js keeps it complete.
 */
const { contractToolRisk } = require("@hay/plugin-sdk/payment-provider");

const contract = contractToolRisk("asaas");

module.exports = {
  read: [...contract.read, "asaas_find_customer", "asaas_get_subscription"],
  write: { ...contract.write, asaas_create_charge: "other_write" },
};
