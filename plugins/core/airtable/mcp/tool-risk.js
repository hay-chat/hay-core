/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * tests/tool-risk.test.js keeps it complete.
 */
module.exports = {
  read: ["airtable_list_tables", "airtable_find_records"],
  // Rows in tables the business explicitly marked writable. No money moves and
  // nothing is deleted; update returns the old values so a change can be undone.
  write: {
    airtable_create_record: "other_write",
    airtable_update_record: "other_write",
  },
  // Not `customerData`: most enabled tables are shared reference data (catalog,
  // hours). Rows that belong to a customer (AIRTABLE_OWNER_EMAIL_FIELD) are
  // filtered to the verified customer inside the tools (lib/access.js).
};
