/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * `destructive` calls for a person's approval. tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: [
    "mews_find_reservation",
    "mews_list_guest_reservations",
    "mews_get_property_info",
    "mews_check_availability",
  ],
  write: {
    // A task for the hotel team: changes nothing about the stay.
    mews_add_staff_note: "note",
    // Creates a reservation enquiry (and a guest profile when the email is new). It moves no
    // money, but a reservation cannot be deleted through the API, only cancelled by staff, so
    // it is the always-held class: a person approves every booking request.
    mews_request_booking: "destructive",
  },
  // A guest's list of stays: core runs it only for a verified customer, and the tool returns
  // only that customer's reservations. mews_find_reservation gates each reservation itself.
  customerData: ["mews_list_guest_reservations"],
};
