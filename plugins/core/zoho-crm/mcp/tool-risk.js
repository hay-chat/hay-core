/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 */
module.exports = {
  read: ["zoho_crm_get_customer"],
  write: {
    // Changes the customer's own contact or lead (name, email, phone, company, address).
    zoho_crm_update_contact: "customer_update",
    // Pipeline changes, not money moves: Zoho deals are forecasts, nothing is charged.
    zoho_crm_create_lead: "other_write",
    zoho_crm_find_or_create_deal: "other_write",
    zoho_crm_update_deal_stage: "other_write",
    // Append-only records for the sales team.
    zoho_crm_add_note: "note",
    zoho_crm_create_task: "note",
  },
  // A customer's contact details, company, deals and notes: core runs it only
  // for a verified customer, and the tool returns only that person. The write
  // tools check access themselves (lib/access.js): core's customerData gate
  // covers reads only.
  customerData: ["zoho_crm_get_customer"],
};
