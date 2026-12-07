/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps it complete.
 *
 * magalu_answer_ticket posts the store's reply in a SAC ticket, to the buyer
 * or to Magalu's SAC team. It moves no money: `other_write`. The tool itself
 * runs only for the seller's own team (staff), checks the ticket is open and
 * keeps contact details out of the text before posting, and is never replayed.
 *
 * magalu_find_orders and magalu_list_tickets browse every buyer's orders and
 * tickets: `customerData`, so core only runs them for a verified caller, and
 * the tools themselves answer only the seller's own team. The single-order
 * and single-ticket reads check the caller against the email/phone on the
 * order (see lib/orders.js).
 */
module.exports = {
  read: [
    "magalu_find_orders",
    "magalu_get_order",
    "magalu_track_delivery",
    "magalu_list_tickets",
    "magalu_get_ticket",
  ],
  write: {
    magalu_answer_ticket: "other_write",
  },
  customerData: ["magalu_find_orders", "magalu_list_tickets"],
};
