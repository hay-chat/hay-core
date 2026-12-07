/**
 * Intelipost tools: the "where is my order" and "how much is shipping" playbook
 * steps. Both read-only.
 *
 *   intelipost_track_shipment  GET /shipment_order/tracking_code/{code}, or
 *                              GET /shipment_order/{n} then /shipment_order/sales_order_number/{n}
 *                              (+ /shipment_order/end_customer/{n} when the order has no recipient)
 *   intelipost_quote_shipping  POST /quote_by_product
 *
 * Who sees what (checked here, never left to the prompt):
 *  - By tracking code: anyone gets the parcel's status, events and estimate (what
 *    the code already shows on a carrier's site). Order numbers and the
 *    destination city are added only for a caller who owns the order.
 *  - By order number: only staff, the verified customer of the conversation, or
 *    a caller who gave the email/phone on the order's recipient. Everyone else
 *    gets the same answer whether or not the order exists.
 *  - Never returned: the recipient's address, CPF/CNPJ, email or phone, the
 *    store's own internal fields (warehouse, invoices, additional_information).
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  ownsRecord,
  matchIdentity,
  hasIdentity,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { intelipost } = require("../lib/client");
const { handle } = require("../lib/format");
const { buildQuoteRequest, shapeQuote } = require("../lib/quote");
const {
  MAX_SHIPMENTS,
  normalizeTrackingCode,
  normalizeOrderNumber,
  recipientContacts,
  hasContacts,
  shapeShipment,
  findByTrackingCode,
  findByOrderNumber,
  fetchRecipient,
} = require("../lib/shipments");

const READ = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });

const amount = z
  .union([z.number(), z.string()])
  .describe("A number; Brazilian spelling such as '0,5' is accepted.");

const NOT_SHOWN =
  "No shipment can be shown for that order number with the details given. Ask the customer " +
  "to check the order number and the email or phone used at checkout, or for the tracking " +
  "code from their shipping email. Do not say whether the order exists.";

const IDENTITY_REQUIRED =
  "Ask the customer for the email or phone used on the order first, then call this tool " +
  "again with it. Or ask for the tracking code from their shipping email.";

function result(shipments, extra = {}) {
  const shown = shipments.slice(0, MAX_SHIPMENTS);
  const more = shipments.length - shown.length;
  return {
    shipments: shown,
    ...extra,
    summary:
      shown.map((s) => s.summary).join(" | ") +
      (more > 0 ? ` | ${more} more shipment${more === 1 ? "" : "s"} not shown.` : ""),
  };
}

/** Whether this caller may see this order: staff, its verified customer, or a matching email/phone. */
async function mayView(order, identity, given) {
  if (identity.trust === "staff") return true;
  if (identity.trust === "none" && !hasIdentity(given)) return false;
  let contacts = recipientContacts(order.end_customer);
  if (!hasContacts(contacts)) {
    contacts = recipientContacts(await fetchRecipient(order.order_number));
    if (!hasContacts(contacts)) return false;
  }
  if (ownsRecord(identity, contacts)) return true;
  return hasIdentity(given) && matchIdentity(contacts, given) !== null;
}

async function trackByCode(trackingCode, identity, given) {
  const code = normalizeTrackingCode(trackingCode);
  const orders = await findByTrackingCode(code);
  if (!orders.length) {
    throw toolError(
      "NOT_FOUND",
      `Intelipost has no shipment with tracking code ${code}. Ask the customer to check the ` +
        "code against their shipping email (a new code can take a day to appear), or look " +
        "the order up by its order number. Do not tell the customer the parcel is lost.",
      { details: { trackingCode: code } },
    );
  }
  const shipments = [];
  for (const order of orders) {
    const detailed = await mayView(order, identity, given);
    shipments.push(shapeShipment(order, { detailed, trackingCode: code }));
  }
  return result(shipments);
}

async function trackByOrder(orderNumber, identity, given) {
  const number = normalizeOrderNumber(orderNumber);
  if (identity.trust === "none" && !hasIdentity(given)) {
    throw toolError("PRECONDITION", IDENTITY_REQUIRED, {
      details: { reason: "IDENTITY_REQUIRED" },
    });
  }
  const orders = await findByOrderNumber(number);
  const visible = [];
  for (const order of orders) {
    if (await mayView(order, identity, given)) visible.push(order);
  }
  if (!visible.length) {
    if (identity.trust === "staff") {
      throw toolError(
        "NOT_FOUND",
        `Intelipost has no shipment for order ${number} (searched as shipment order and as ` +
          "sales order number). The order may not have been sent to Intelipost yet.",
        { details: { orderNumber: number } },
      );
    }
    throw toolError("NOT_FOUND", NOT_SHOWN);
  }
  return result(visible.map((order) => shapeShipment(order, { detailed: true })));
}

function registerShippingTools(server) {
  server.registerTool(
    "intelipost_track_shipment",
    {
      description:
        "Track an order shipped through Intelipost, by the parcel's tracking code or by the " +
        "order number. Returns per parcel: stage (preparing, action_required, ready_to_ship, " +
        "in_transit, out_for_delivery, delivered, delivery_failed, canceled), Intelipost's " +
        "status label, the latest event and history (newest first, Portuguese as the carrier " +
        "wrote it), estimated delivery date, delivery date, and tracking.isStale when the " +
        "parcel has stopped moving; plus carrier, service and the tracking page link. " +
        "A tracking code works for anyone. An order number works only for staff, the " +
        "verified customer, or when the customer gives the email or phone used on the order " +
        "(pass it as email/phone). The recipient's address and documents are never returned.",
      inputSchema: {
        tracking_code: z
          .string()
          .optional()
          .describe(
            "Tracking code from the shipping email, e.g. 'PZ562304306BR'. Spaces and lower " +
              "case are accepted. Give this or order_number.",
          ),
        order_number: z
          .string()
          .optional()
          .describe(
            "The store's order number, e.g. '156151' or '#156151' (shipment order or sales " +
              "order number). Give this or tracking_code.",
          ),
        email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
        phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
      },
      annotations: READ,
    },
    handle(async ({ tracking_code, order_number, email, phone }, extra) => {
      const identity = callerIdentity(extra);
      const given = { email: email?.trim() || undefined, phone: phone?.trim() || undefined };
      if (tracking_code && tracking_code.trim()) {
        return trackByCode(tracking_code, identity, given);
      }
      if (order_number && order_number.trim()) {
        return trackByOrder(order_number, identity, given);
      }
      throw toolError(
        "BAD_INPUT",
        "Give the tracking code or the order number. Ask the customer for either one.",
      );
    }),
  );

  server.registerTool(
    "intelipost_quote_shipping",
    {
      description:
        "Quote shipping to a Brazilian CEP with the store's Intelipost carriers and freight " +
        "rules. Returns the delivery options sorted by price (service, carrier, price in BRL " +
        "as the customer pays it, delivery time in business days, estimated date), with the " +
        "cheapest and fastest in `summary`. Needs each item's packaged weight (kg), " +
        "dimensions (cm) and unit price. A quote is not a booking.",
      inputSchema: {
        destination_cep: z
          .string()
          .describe(
            "Customer's CEP, 8 digits, e.g. '04304-011'. Dots, hyphens and spaces are fine.",
          ),
        items: z
          .array(
            z.object({
              weight_kg: amount.describe("Packaged weight of ONE unit in kg, e.g. 0.35."),
              length_cm: amount.describe("Length of one unit in cm, e.g. 20."),
              height_cm: amount.describe("Height of one unit in cm, e.g. 5."),
              width_cm: amount.describe("Width of one unit in cm, e.g. 15."),
              unit_price: amount.describe("Price of one unit in BRL, e.g. 89.90 or '89,90'."),
              quantity: z.number().int().optional().describe("Units of this item. Default 1."),
              sku: z
                .string()
                .optional()
                .describe("Product SKU; lets the store's SKU freight rules apply. Optional."),
            }),
          )
          .describe("The items being shipped, each with weight, dimensions and price of one unit."),
        origin_cep: z
          .string()
          .optional()
          .describe("Ship-from CEP. Leave empty to use the store's CEP from the settings."),
      },
      annotations: READ,
    },
    handle(async (args) => {
      const request = buildQuoteRequest(args, process.env.INTELIPOST_ORIGIN_CEP);
      const content = await intelipost("POST", "/quote_by_product", { body: request });
      return shapeQuote(content, request);
    }),
  );
}

module.exports = { registerShippingTools };
