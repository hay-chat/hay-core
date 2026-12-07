/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Hay.chat core runs reads freely, simulates writes in the playground and holds
 * money moves and irreversible actions for approval. tests/tool-risk.test.js
 * keeps the list complete.
 */
module.exports = {
  read: [
    "cloudbeds_get_property_info",
    "cloudbeds_check_availability",
    // Opens only a reservation the caller proves is theirs (confirmation number
    // plus last name or email, or core's verified customer): lib/reservations.js.
    // Not customerData, because guests are rarely verified in a hotel chat and
    // the tool does its own check.
    "cloudbeds_find_reservation",
  ],
  write: {
    // A note for the front desk (and the estimated arrival time): nothing is charged or freed.
    cloudbeds_add_reservation_request: "note",
    // New dates re-price the stay: it changes what the guest pays, like an exchange.
    cloudbeds_change_reservation_dates: "exchange",
    // A cancelled booking cannot be taken back and may carry a fee: always held.
    cloudbeds_cancel_reservation: "destructive",
  },
};
