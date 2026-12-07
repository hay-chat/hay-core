/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold risky ones for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["zoho_desk_find_tickets", "zoho_desk_get_ticket", "zoho_desk_search_articles"],
  write: {
    // Opening a ticket or leaving a private comment changes nothing the
    // customer has and can be undone by the team (same class as Freshdesk/Zendesk).
    zoho_desk_create_ticket: "note",
    zoho_desk_add_comment: "note",
    // Emails the customer, or changes how the team sees the ticket (closing may
    // send Zoho Desk's closure email).
    zoho_desk_add_reply: "other_write",
    zoho_desk_update_ticket: "other_write",
  },
  // A customer's tickets and ticket threads: core runs these only for a
  // verified customer, and they return only that customer's records. The write
  // tools check access themselves (lib/desk.js loadTicket): core's customerData
  // gate covers reads only.
  customerData: ["zoho_desk_find_tickets", "zoho_desk_get_ticket"],
};
