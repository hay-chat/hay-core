/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold risky writes for approval. tests/tool-risk.test.js keeps it complete.
 *
 * Nothing here moves money or deletes data: tickets are created, annotated,
 * replied to, routed and closed (a closed ticket can be reopened).
 */
module.exports = {
  read: ["gorgias_find_customer", "gorgias_get_ticket", "gorgias_list_teams_and_agents"],
  write: {
    // Records for the team; the customer never sees them.
    gorgias_create_ticket: "note",
    gorgias_add_note: "note",
    // Reaches the customer, or changes how the team works the ticket.
    gorgias_reply_to_ticket: "other_write",
    gorgias_assign_ticket: "other_write",
    gorgias_tag_ticket: "other_write",
    gorgias_set_ticket_status: "other_write",
  },
  // Return a customer's profile or tickets: core runs them only for a verified
  // customer, and they return only that customer's records.
  customerData: ["gorgias_find_customer", "gorgias_get_ticket"],
};
