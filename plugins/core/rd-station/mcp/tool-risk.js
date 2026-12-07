/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 *
 * Nothing here moves money or deletes anything. Capturing a lead, saving a
 * contact's fields or tags and opening a deal record what the customer said
 * (customer_update); notes and follow-up tasks are internal notes for the team.
 */
module.exports = {
  read: ["rdstation_find_contact"],
  write: {
    rdstation_record_conversion: "customer_update",
    rdstation_save_contact: "customer_update",
    rdstation_tag_contact: "customer_update",
    rdstation_crm_create_deal: "customer_update",
    rdstation_crm_add_note: "note",
    rdstation_crm_create_task: "note",
  },
  // Returns a customer's profile and deals: core runs it only for a verified
  // customer, and it returns only that customer's own record.
  customerData: ["rdstation_find_contact"],
};
