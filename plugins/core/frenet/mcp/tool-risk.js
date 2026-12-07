/**
 * Risk class of every tool this server registers (see @hay/plugin-sdk/tool-risk).
 * Every tool only reads, and no result carries personal data: tracking returns
 * carrier events, the CEP lookup a public address range. tests/tool-risk.test.js
 * keeps the list complete.
 */
module.exports = {
  read: [
    "frenet_quote_shipping",
    "frenet_track_shipment",
    "frenet_list_carriers",
    "frenet_lookup_cep",
  ],
  write: {},
};
