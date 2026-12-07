/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold destructive actions for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["activecampaign_get_contact"],
  write: {
    activecampaign_update_contact: "customer_update",
    // Consent changes on the customer's own record. Neither is "destructive":
    // an unsubscribe must be honoured at once, never wait in an approval queue
    // (customer_update runs unless the owner switches that category to approval).
    activecampaign_subscribe_to_list: "customer_update",
    activecampaign_unsubscribe: "customer_update",
    // Tags, events and deals can start the team's automations; no money moves.
    activecampaign_add_tag: "other_write",
    activecampaign_remove_tag: "other_write",
    activecampaign_track_event: "other_write",
    activecampaign_create_deal: "other_write",
    activecampaign_move_deal_stage: "other_write",
    activecampaign_add_note: "note",
  },
  // A customer's contact record (lists, tags, fields, deals): core runs it only
  // for a verified customer, and the tool returns only that customer's contact
  // (lib/identity.js). The write tools get the same check in the tool itself.
  customerData: ["activecampaign_get_contact"],
};
