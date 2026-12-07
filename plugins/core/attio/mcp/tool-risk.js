/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 */
module.exports = {
  read: ["attio_get_contact"],
  write: {
    // Creates or changes a person (name, email, phone, job title, company).
    attio_save_contact: "customer_update",
    // CRM records, not money moves: Attio deals are forecasts, nothing is charged.
    attio_find_or_create_company: "other_write",
    attio_find_or_create_deal: "other_write",
    attio_move_deal_stage: "other_write",
    attio_add_to_list: "other_write",
    // Append-only records for the team.
    attio_add_note: "note",
    attio_create_task: "note",
  },
  // A person's contact details, company, deals and lists: core runs it only for
  // a verified customer, and the tool returns only that person. The write tools
  // check access themselves (lib/access.js): core's customerData gate covers
  // reads only.
  customerData: ["attio_get_contact"],
};
