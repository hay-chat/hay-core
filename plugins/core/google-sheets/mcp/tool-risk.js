/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["google_sheets_list_sheets", "google_sheets_find_rows"],
  // No money moves and nothing is deleted. Appends only reach tabs the business
  // allowed; updates only the columns it listed, only on the verified customer's
  // own row (or by staff), and return the old values so a change can be undone.
  write: {
    google_sheets_append_row: "other_write",
    google_sheets_update_row: "other_write",
  },
  // Not `customerData`: many enabled tabs are shared reference data (price list,
  // stock). Rows that belong to a customer (GOOGLE_SHEETS_OWNER_COLUMN) are
  // filtered to the verified customer inside the tools (lib/access.js).
};
