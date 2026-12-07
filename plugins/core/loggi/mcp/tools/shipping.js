/**
 * Loggi tools: the "where is my order" and "how much is shipping" playbook
 * steps. Both read-only.
 *
 *   loggi_track_package   integrator handshake (cached) + GET …/packages/{code}/tracking
 *   loggi_quote_shipping  integrator handshake (cached) + POST …/quotations
 *
 * Out of scope: creating shipments and labels, updating or cancelling a
 * package, the tracking webhook and Loggi Pontos.
 */

const { z } = require("zod");
const { loggi } = require("../lib/client");
const { handle } = require("../lib/format");
const { buildQuoteRequest, shapeQuote } = require("../lib/quote");
const { normalizeTrackingCode, buildTracking } = require("../lib/tracking");

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });

const amount = z
  .union([z.number(), z.string()])
  .describe("A number; Brazilian spelling such as '0,5' is accepted.");

function registerShippingTools(server) {
  server.registerTool(
    "loggi_track_package",
    {
      description:
        "Track a parcel the store shipped with Loggi by its tracking code. Returns the current " +
        "status (label_created, in_transit, awaiting_pickup, delivered, delivery_failed, " +
        "returned, cancelled, lost, damaged, held, needs_store_action or exception) with " +
        "Loggi's own label and description in Portuguese, the city/state of the latest " +
        "update, the expected date of the first delivery attempt, the delivery date when " +
        "delivered, the status history (newest first), the Correios agency when the parcel " +
        "waits for pickup there, and whether it has stopped moving (tracking.isStale). It " +
        "never returns the recipient's address or who received the parcel. Use `summary` " +
        "for the reply.",
      inputSchema: {
        tracking_code: z
          .string()
          .describe(
            "The Loggi tracking code from the shipping email, e.g. 'AM1007503594LG'. Spaces " +
              "and lower case are accepted.",
          ),
      },
      annotations: READ,
    },
    handle(async ({ tracking_code }) => {
      const code = normalizeTrackingCode(tracking_code);
      const raw = await loggi("GET", `/packages/${encodeURIComponent(code)}/tracking`, {
        allowNotFound: true,
      });
      return buildTracking(code, raw);
    }),
  );

  server.registerTool(
    "loggi_quote_shipping",
    {
      description:
        "Quote Loggi shipping from the store to a Brazilian address for one parcel. Returns " +
        "the Loggi services available (e.g. Loggi Econômico, Loggi Expresso) sorted by price, " +
        "with the price in BRL and the delivery days, and the cheapest and fastest in " +
        "`summary`. Loggi prices from the address, so it needs the customer's CEP, street, " +
        "city and state, plus the packaged weight (kg, up to 30), size (cm, up to 100 per " +
        "side) and value of the goods. The price is Loggi's charge to the store; a quote is " +
        "not a booking.",
      inputSchema: {
        destination_cep: z
          .string()
          .describe("Customer's CEP, 8 digits, e.g. '01310-100'. Dots, hyphens and spaces are fine."),
        destination_street: z
          .string()
          .describe("Customer's street name, e.g. 'Avenida Paulista'."),
        destination_number: z
          .string()
          .optional()
          .describe("House or building number, e.g. '1578' or 'S/N'. Optional."),
        destination_city: z.string().describe("Customer's city, e.g. 'São Paulo'."),
        destination_state: z
          .string()
          .describe("Customer's state, as the UF or the name, e.g. 'SP' or 'São Paulo'."),
        weight_kg: amount.describe("Packaged weight of the parcel in kg, e.g. 0.8. Up to 30."),
        length_cm: amount.describe("Parcel length in cm, e.g. 30. Up to 100."),
        width_cm: amount.describe("Parcel width in cm, e.g. 20. Up to 100."),
        height_cm: amount.describe("Parcel height in cm, e.g. 10. Up to 100."),
        goods_value: amount.describe(
          "Value of the items in the parcel in BRL, e.g. 129.90 or '129,90'.",
        ),
      },
      annotations: READ,
    },
    handle(async (args) => {
      const request = buildQuoteRequest(args);
      const raw = await loggi("POST", "/quotations", { body: request });
      return shapeQuote(raw, request);
    }),
  );
}

module.exports = { registerShippingTools };
