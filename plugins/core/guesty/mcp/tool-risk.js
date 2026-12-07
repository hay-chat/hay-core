/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * risky writes for approval. tests/tool-risk.test.js keeps it complete.
 *
 * None of these is `customerData`: core runs those only for a verified
 * customer, while a guest from Airbnb or Booking.com usually is not one. The
 * reservation tools gate themselves instead (confirmation code + email, phone
 * or last name on the booking; see lib/reservations.js).
 */
module.exports = {
  read: [
    "guesty_find_reservation",
    "guesty_get_check_in_details",
    "guesty_get_listing_info",
    // POST /quotes creates a price quote that expires on its own; nothing is booked or held.
    "guesty_check_availability",
  ],
  write: {
    // Internal comment / inbox note the team reads; the guest sees nothing.
    guesty_add_reservation_note: "note",
    guesty_hand_off_to_team: "note",
    // Creates a task that sends the host's staff to the property.
    guesty_report_issue: "other_write",
  },
};
