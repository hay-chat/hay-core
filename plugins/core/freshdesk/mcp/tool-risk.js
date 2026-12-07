/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold risky ones for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["freshdesk_find_contact", "freshdesk_get_ticket", "freshdesk_search_articles"],
  write: {
    // Opening a ticket or leaving an internal note changes nothing the customer
    // has and can be undone by the team (same class as Zendesk's create_ticket).
    freshdesk_create_ticket: "note",
    freshdesk_add_note: "note",
    // Emails the customer, or changes who owns / how the team sees the ticket.
    freshdesk_reply_to_ticket: "other_write",
    freshdesk_assign_ticket: "other_write",
    freshdesk_update_ticket: "other_write",
  },
  // Returns a customer's profile and ticket history: core runs it only for a
  // verified customer, and it returns only that customer's contact.
  customerData: ["freshdesk_find_contact"],
};
