/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold irreversible ones for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["mailchimp_list_audiences", "mailchimp_get_subscriber", "mailchimp_get_contact_activity"],
  // Return the verified customer's own contact only (lib/access.js).
  customerData: ["mailchimp_get_subscriber", "mailchimp_get_contact_activity"],
  write: {
    // Adds an address (pending confirmation under double opt-in) or updates the
    // customer's own fields; never re-subscribes anyone who opted out.
    mailchimp_subscribe_contact: "customer_update",
    // Tags on the customer's own contact; they can start merchant automations.
    mailchimp_update_tags: "customer_update",
    // Cannot be undone through the API (Mailchimp refuses to re-subscribe an
    // unsubscribed contact), so it is held for approval like any irreversible write.
    mailchimp_unsubscribe_contact: "destructive",
  },
};
