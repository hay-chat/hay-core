/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["monday_list_boards", "monday_find_items", "monday_get_item"],
  // Only on boards the business explicitly marked writable. No money moves and
  // nothing is deleted; change_status returns the old value so it can be undone.
  write: {
    monday_create_item: "other_write",
    monday_add_update: "note",
    monday_change_status: "other_write",
  },
  // Not `customerData`: an enabled board can be shared reference data (a
  // roadmap, a status page). Items that belong to a customer
  // (MONDAY_CUSTOMER_EMAIL_COLUMN) are filtered to the verified customer inside
  // the tools (lib/access.js).
};
