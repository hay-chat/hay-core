/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Both tools only read. intelipost_track_shipment is not `customerData`: a
 * tracking code works for anyone (it returns no personal data), and an order
 * number is gated in the tool itself (staff, the verified customer, or a
 * matching email/phone). tests/tool-risk.test.js keeps the list complete.
 */
module.exports = {
  read: ["intelipost_track_shipment", "intelipost_quote_shipping"],
  write: {},
};
