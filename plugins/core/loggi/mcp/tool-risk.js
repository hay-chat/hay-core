/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Both tools only read. Tracking leaves out the recipient's address, who
 * received the parcel and the pickup driver, so it carries no personal data;
 * the tracking code itself is what the customer was given to follow the parcel.
 * tests/tool-risk.test.js keeps the list complete.
 */
module.exports = {
  read: ["loggi_track_package", "loggi_quote_shipping"],
  write: {},
};
