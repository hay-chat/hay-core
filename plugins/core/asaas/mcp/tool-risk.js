/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * The five payment_provider contract tools come from the SDK: asaas_refund is
 * a `refund` (destructive, held for approval under the org's action policy),
 * the rest are reads. Creating a charge bills a customer for a caller-chosen
 * amount, so it is `destructive`: core always holds it for a person's approval
 * while approval is on (an `other_write` that is classified would run unheld).
 * asaas_find_customer and asaas_get_subscription return a customer's billing,
 * so they are `customerData`: core runs them only for a verified customer or
 * staff. tests/tool-risk.test.js keeps it complete.
 */
const { contractToolRisk } = require("@hay/plugin-sdk/payment-provider");

const contract = contractToolRisk("asaas");
const customerReads = ["asaas_find_customer", "asaas_get_subscription"];

module.exports = {
  read: [...contract.read, ...customerReads],
  write: { ...contract.write, asaas_create_charge: "destructive" },
  customerData: customerReads,
};
