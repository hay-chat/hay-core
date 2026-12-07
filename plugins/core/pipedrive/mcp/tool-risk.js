/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 */
module.exports = {
  read: ["pipedrive_get_contact"],
  write: {
    // Creates or changes a person (name, email, phone, organization).
    pipedrive_save_contact: "customer_update",
    // Pipeline changes, not money moves: Pipedrive deals are forecasts, nothing is charged.
    pipedrive_find_or_create_deal: "other_write",
    pipedrive_move_deal_stage: "other_write",
    pipedrive_create_lead: "other_write",
    // Append-only records for the sales team.
    pipedrive_add_note: "note",
    pipedrive_schedule_follow_up: "note",
  },
  // A person's contact details, organization, deals, leads and activities: core
  // runs it only for a verified customer, and the tool returns only that person.
  // The write tools check access themselves (lib/access.js): core's
  // customerData gate covers reads only.
  customerData: ["pipedrive_get_contact"],
};
