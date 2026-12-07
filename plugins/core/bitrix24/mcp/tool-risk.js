/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold risky writes for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["bitrix24_find_customer", "bitrix24_list_pipeline_stages"],
  write: {
    // Changes a person's name, job title, emails or phones.
    bitrix24_update_contact: "customer_update",
    // Pipeline records, not money moves: a Bitrix24 deal is a forecast, nothing is charged.
    // Won/lost and reopening are refused unless a team member drives the tool.
    bitrix24_create_lead: "other_write",
    bitrix24_find_or_create_deal: "other_write",
    bitrix24_move_deal_stage: "other_write",
    // Append-only records for the team.
    bitrix24_add_comment: "note",
    bitrix24_schedule_follow_up: "note",
  },
  // A person's contact details, leads and deals: core runs it only for a verified
  // customer, and the tool returns only that person's records. The write tools
  // check access themselves (lib/access.js): core's customerData gate covers reads only.
  customerData: ["bitrix24_find_customer"],
};
