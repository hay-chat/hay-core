/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 *
 * Notes, assignment, tags and status are the team's own bookkeeping and can be
 * undone (like Zendesk's ticket updates): `note`. The hand-off creates a
 * conversation the team sees: `note`. A reply is emailed to the customer in the
 * team's name and cannot be unsent: `other_write`.
 */
module.exports = {
  read: [
    "helpscout_find_customer",
    "helpscout_get_conversation",
    "helpscout_list_mailboxes",
    "helpscout_search_docs",
  ],
  write: {
    helpscout_create_conversation: "note",
    helpscout_add_note: "note",
    helpscout_assign_conversation: "note",
    helpscout_tag_conversation: "note",
    helpscout_set_conversation_status: "note",
    helpscout_reply_to_customer: "other_write",
  },
  // Returns a customer's profile and history by email: core runs it only for a
  // verified customer, and it returns only that customer's record.
  customerData: ["helpscout_find_customer"],
};
