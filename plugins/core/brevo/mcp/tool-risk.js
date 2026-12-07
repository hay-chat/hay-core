/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold destructive actions for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["brevo_get_contact"],
  write: {
    brevo_update_contact: "customer_update",
    // Consent changes on the customer's own record. None is "destructive": an
    // opt-out must be honoured at once, never wait in an approval queue
    // (customer_update runs unless the owner switches that category to approval).
    // The email blocklist is only ever set here, never lifted; the merchant can
    // lift it in Brevo, so it is not irreversible for the business.
    brevo_add_to_list: "customer_update",
    brevo_remove_from_list: "customer_update",
    brevo_unsubscribe: "customer_update",
    // Deals and events can start the team's automations; no money moves.
    brevo_create_deal: "other_write",
    brevo_track_event: "other_write",
    brevo_add_note: "note",
  },
  // A customer's contact record (attributes, lists, blocklist): core runs it only
  // for a verified customer, and the tool returns only that customer's contact
  // (lib/identity.js). The write tools get the same check in the tool itself.
  customerData: ["brevo_get_contact"],
};
