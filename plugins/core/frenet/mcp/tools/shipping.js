/**
 * Frenet tools: the "how much is shipping", "where is my order" and "is my
 * address right" playbook steps. All read-only.
 *
 *   frenet_quote_shipping   POST /shipping/quote
 *   frenet_track_shipment   GET /shipping/info (cached, to resolve the carrier) + POST /tracking/trackinginfo
 *   frenet_list_carriers    GET /shipping/info
 *   frenet_lookup_cep       GET /CEP/Address/{cep}
 *
 * TODO: creating orders / labels, cancelling labels and the tracking webhook are
 * out of scope for this first version.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { frenet, providerMessage } = require("../lib/client");
const { handle, compact, normalizeCep } = require("../lib/format");
const { buildQuoteRequest, shapeQuote } = require("../lib/quote");
const { normalizeTrackingNumber, buildTracking } = require("../lib/tracking");
const { fetchServices, groupByCarrier, resolveTrackingService } = require("../lib/services");

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });

const amount = z
  .union([z.number(), z.string()])
  .describe("A number; Brazilian spelling such as '0,5' is accepted.");

function registerShippingTools(server) {
  server.registerTool(
    "frenet_quote_shipping",
    {
      description:
        "Quote shipping for items to a Brazilian CEP across the carriers enabled on the store's " +
        "Frenet account. Returns the options sorted by price (carrier, service, price in BRL " +
        "with the store's shipping rules applied, delivery days after posting), the cheapest " +
        "and fastest in `summary`, and the services that could not quote with their reason. " +
        "Needs each item's packaged weight (kg) and dimensions (cm) and the order value. " +
        "A quote is not a booking.",
      inputSchema: {
        destination_cep: z
          .string()
          .describe(
            "Customer's CEP, 8 digits, e.g. '01310-100'. Dots, hyphens and spaces are fine.",
          ),
        items: z
          .array(
            z.object({
              weight_kg: amount.describe("Packaged weight of ONE unit in kg, e.g. 0.35."),
              length_cm: amount.describe("Length of one unit in cm, e.g. 20."),
              height_cm: amount.describe("Height of one unit in cm, e.g. 5."),
              width_cm: amount.describe("Width of one unit in cm, e.g. 15."),
              quantity: z.number().int().optional().describe("Units of this item. Default 1."),
              sku: z.string().optional().describe("Product SKU, optional."),
            }),
          )
          .describe("The items being shipped, each with weight and dimensions of one unit."),
        order_value: amount.describe(
          "Total value of the items in BRL (used for insurance), e.g. 129.90 or '129,90'.",
        ),
        origin_cep: z
          .string()
          .optional()
          .describe("Ship-from CEP. Leave empty to use the store's CEP from the settings."),
        service_code: z
          .string()
          .optional()
          .describe("Quote only this Frenet service code (from frenet_list_carriers). Optional."),
      },
      annotations: READ,
    },
    handle(async (args) => {
      const request = buildQuoteRequest(args, process.env.FRENET_ORIGIN_CEP);
      const raw = await frenet("POST", "/shipping/quote", { body: request });
      return shapeQuote(raw, request);
    }),
  );

  server.registerTool(
    "frenet_track_shipment",
    {
      description:
        "Track a parcel shipped through Frenet by its tracking number, for any carrier on the " +
        "store's account (Correios, Jadlog, Loggi, ...). Returns the current status " +
        "(in_transit, out_for_delivery, awaiting_pickup, delivered, delivery_failed or " +
        "returned), the latest event (description, location, time), the event history, the " +
        "delivery date when delivered, the carrier's tracking link, and whether the parcel " +
        "has stopped moving (tracking.isStale). Event descriptions are in Portuguese as the " +
        "carrier wrote them. Correios codes (AA123456789BR) need nothing else; for other " +
        "carriers give the carrier name or the service code, or the tool lists the carriers " +
        "to ask the customer about.",
      inputSchema: {
        tracking_code: z
          .string()
          .describe(
            "The tracking number from the shipping email, e.g. 'AA123456789BR'. Spaces and " +
              "lower case are accepted.",
          ),
        carrier: z
          .string()
          .optional()
          .describe("Carrier that shipped the parcel, by name or code, e.g. 'Jadlog'. Optional."),
        service_code: z
          .string()
          .optional()
          .describe(
            "Frenet service code or service name of the shipment (e.g. '03220' or 'SEDEX'), when " +
              "the order has it. Optional.",
          ),
      },
      annotations: READ,
    },
    handle(async ({ tracking_code, carrier, service_code }) => {
      const code = normalizeTrackingNumber(tracking_code);
      const service = await resolveTrackingService({
        serviceCode: service_code,
        carrier,
        trackingCode: code,
      });
      const raw = await frenet("POST", "/tracking/trackinginfo", {
        body: { ShippingServiceCode: String(service.serviceCode), TrackingNumber: code },
        allowNotFound: true,
      });
      return buildTracking(code, raw, service);
    }),
  );

  server.registerTool(
    "frenet_list_carriers",
    {
      description:
        "List the carriers and shipping services enabled on the store's Frenet account, with " +
        "their service codes. Use it to answer 'which carriers do you ship with?' or to find " +
        "the carrier or service code for frenet_track_shipment / frenet_quote_shipping.",
      inputSchema: {},
      annotations: READ,
    },
    handle(async () => {
      const services = await fetchServices();
      const carriers = groupByCarrier(services);
      if (!carriers.length) {
        return {
          carriers: [],
          summary:
            "No shipping services are enabled on this Frenet account. The store team enables " +
            "carriers in the Frenet panel.",
        };
      }
      return {
        carriers,
        summary:
          `The store ships with ${carriers.length} carrier${carriers.length === 1 ? "" : "s"} ` +
          `through Frenet: ${carriers
            .map(
              (c) =>
                `${c.carrier || c.carrierCode} (${c.services.map((s) => s.service || s.serviceCode).join(", ")})`,
            )
            .join("; ")}.`,
      };
    }),
  );

  server.registerTool(
    "frenet_lookup_cep",
    {
      description:
        "Look up the street, district, city and state of a Brazilian CEP. Use it to confirm a " +
        "customer's delivery address or to spot a mistyped CEP before quoting or blaming the " +
        "carrier. A CEP that covers a whole city returns no street.",
      inputSchema: {
        cep: z.string().describe("The CEP, 8 digits, e.g. '01310-100'."),
      },
      annotations: READ,
    },
    handle(async ({ cep }) => {
      const digits = normalizeCep(cep, "cep");
      const raw = await frenet("GET", `/CEP/Address/${digits}`, { allowNotFound: true });
      const address = compact({
        cep: `${digits.slice(0, 5)}-${digits.slice(5)}`,
        street: clean(raw?.Street),
        district: clean(raw?.District),
        city: clean(raw?.City),
        state: clean(raw?.UF),
      });
      // TODO(verify): how Frenet answers an unknown CEP is not documented (a 404,
      // or a 200 with `Message` and empty fields); both are handled.
      if (!address.city) {
        const said = providerMessage(raw);
        throw toolError(
          "NOT_FOUND",
          `CEP ${address.cep} was not found. Ask the customer to check it (the Correios ` +
            "'Busca CEP' page can confirm it).",
          { details: { cep: address.cep, ...(said ? { frenetMessage: said } : {}) } },
        );
      }
      return {
        ...address,
        summary:
          `CEP ${address.cep}: ` +
          [
            address.street,
            address.district,
            `${address.city}${address.state ? `/${address.state}` : ""}`,
          ]
            .filter(Boolean)
            .join(", ") +
          ".",
      };
    }),
  );
}

function clean(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

module.exports = { registerShippingTools };
