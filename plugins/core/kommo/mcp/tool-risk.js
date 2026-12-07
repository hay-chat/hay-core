/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 */
module.exports = {
  read: ["kommo_find_contact", "kommo_get_contact", "kommo_list_pipelines"],
  write: {
    // Pipeline changes, not money moves: Kommo leads are sales opportunities,
    // nothing is charged or refunded. Closing a lead as won/lost can be reopened
    // by the team in Kommo.
    kommo_create_lead: "other_write",
    kommo_move_lead_stage: "other_write",
    // Append-only records for the team.
    kommo_add_note: "note",
    kommo_create_task: "note",
  },
  // A contact's details and leads: core runs these only for a verified customer,
  // and the tools return only that contact. The write tools check access
  // themselves (lib/access.js): core's customerData gate covers reads only.
  customerData: ["kommo_find_contact", "kommo_get_contact"],
};
