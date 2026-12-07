/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core uses it to run reads freely, simulate writes in the playground
 * and hold irreversible ones for approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["list_event_types", "get_available_slots", "list_bookings", "get_booking"],
  // Both return the verified customer's own meetings only (lib/identity.js).
  customerData: ["list_bookings", "get_booking"],
  // Calendar side effects, not money moves (same classes as the Cal.com plugin).
  write: {
    // Books a meeting Calendly confirms by email; the customer can still cancel or move it.
    create_booking: "other_write",
    // Creates a one-time booking link; nothing is booked until the customer uses it.
    create_scheduling_link: "other_write",
    // Frees the slot for good and emails the invitee: always held for approval.
    cancel_booking: "destructive",
  },
};
