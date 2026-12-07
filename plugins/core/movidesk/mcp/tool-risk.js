/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold risky ones for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["movidesk_find_customer", "movidesk_get_ticket"],
  write: {
    // Opening a ticket or leaving an internal note changes nothing the customer
    // has and can be undone by the team (same class as Freshdesk's).
    movidesk_create_ticket: "note",
    movidesk_add_note: "note",
    // Shows in the customer's ticket history and may be emailed to them.
    movidesk_add_reply: "other_write",
  },
  // Return a customer's profile, ticket history or ticket thread: core runs
  // them only for a verified customer, and they return only that customer's own.
  customerData: ["movidesk_find_customer", "movidesk_get_ticket"],
};
