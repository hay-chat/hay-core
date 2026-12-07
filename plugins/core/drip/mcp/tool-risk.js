/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps the list complete.
 *
 * Nothing here moves money or deletes anything.
 * - Lead capture, subscriber details and tags change the customer's record:
 *   customer_update.
 * - Unsubscribing is also customer_update, on purpose: it is the customer's own
 *   request to stop email, it must be honoured at once, and holding it for
 *   approval (`destructive` is always held) would keep mailing someone who asked
 *   to stop. It only ever reduces what is sent, and the tool checks identity.
 * - Recording an event and starting a campaign or workflow can make Drip send
 *   email: other_write.
 */
module.exports = {
  read: ["drip_find_subscriber", "drip_list_sequences"],
  write: {
    drip_capture_lead: "customer_update",
    drip_save_subscriber: "customer_update",
    drip_tag_subscriber: "customer_update",
    drip_unsubscribe: "customer_update",
    drip_record_event: "other_write",
    drip_start_sequence: "other_write",
  },
  // Returns a customer's profile: core runs it only for a verified customer,
  // and it returns only that customer's own record.
  customerData: ["drip_find_subscriber"],
};
