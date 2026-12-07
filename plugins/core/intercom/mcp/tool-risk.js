/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 *
 * None of the writes move money or delete anything: a conversation can be
 * reopened, reassigned and untagged, and a note only reaches the team.
 */
module.exports = {
  read: [
    "intercom_find_customer",
    "intercom_get_conversation",
    "intercom_search_help_articles",
    "intercom_list_teams",
  ],
  write: {
    intercom_hand_off_to_team: "other_write",
    intercom_add_note: "note",
    intercom_reply_to_customer: "other_write",
    intercom_assign_conversation: "other_write",
    intercom_tag_conversation: "other_write",
    intercom_set_conversation_status: "other_write",
  },
  // A customer's profile and conversation history: core runs these only for a
  // verified customer, and they return only that customer's records.
  customerData: ["intercom_find_customer", "intercom_get_conversation"],
};
