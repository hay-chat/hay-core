/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * destructive actions for approval. tests/tool-risk.test.js keeps it complete.
 * Same classes as the Cal.com plugin.
 */
module.exports = {
  read: ["list_event_types", "get_available_slots", "list_bookings", "get_booking"],
  // Appointments are calendar side effects, not money moves.
  write: {
    create_booking: "other_write",
    // Re-checks the new time first and keeps the same event (and Meet link).
    reschedule_booking: "other_write",
    // Frees the customer's slot for good: always held for approval.
    cancel_booking: "destructive",
  },
  // A customer's appointments: core runs these only for a verified customer and
  // the tools return only theirs (lib/respond.js). The write tools run the same
  // check themselves: core's customerData gate covers reads only.
  customerData: ["list_bookings", "get_booking"],
};
