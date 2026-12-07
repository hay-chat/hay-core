/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 *
 * Internal notes are the team's own record: `note`. The hand-off creates a
 * conversation the team sees: `note`. Assignment, tags and status change how the
 * team works the conversation (who owns it, which queue, whether it is closed),
 * and a reply is emailed to the customer in the team's name and cannot be
 * unsent: `other_write`, so a merchant can hold them for approval.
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
    helpscout_assign_conversation: "other_write",
    helpscout_tag_conversation: "other_write",
    helpscout_set_conversation_status: "other_write",
    helpscout_reply_to_customer: "other_write",
  },
  // Return a customer's profile and history, or a conversation's thread: core
  // runs them only for a verified customer, and they return only that
  // customer's own (staff see any).
  customerData: ["helpscout_find_customer", "helpscout_get_conversation"],
};
