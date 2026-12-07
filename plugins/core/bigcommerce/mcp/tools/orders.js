/**
 * Order tools: one rich read, narrow bounded writes.
 *
 *   bigcommerce_get_order                  GET /v2/orders/{id} + products, shipments, shipping_addresses
 *   bigcommerce_update_shipping_address    PUT /v2/orders/{id}/shipping_addresses/{addressId}  pre-dispatch, verified owner
 *   bigcommerce_cancel_order               PUT /v2/orders/{id} {status_id: 5}                   pre-dispatch, verified owner, held
 *
 * Docs: https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/orders/get-order
 *       https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/orders/update-order
 *         ("Send only the fields you want to change … behave like a PATCH")
 *       https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/orders/order-shipping-addresses/update-order-shipping-address
 *         ("Updating a shipping address will NOT trigger the recalculation of shipping cost and tax")
 *
 * The shipping-address PUT does not say whether omitted fields are kept, so the
 * tool sends the full address: the current one with the changed fields merged in.
 *
 * No store-wide order browsing on purpose: a customer-facing agent must only
 * see the orders of the customer it is talking to.
 */

const { z } = require("zod");
const { SHOPPER_EMAIL_HINT, SHOPPER_PHONE_HINT } = require("@hay/plugin-sdk/identity");
const { bcApi, bcListV2 } = require("../lib/client");
const { ok, fail, toolError, clean, READ, WRITE, DESTRUCTIVE } = require("../lib/format");
const {
  STATUS,
  getOrder,
  assertOrderReadable,
  assertMayChangeOrders,
  assertOrderOwner,
  orderDetails,
  dispatchState,
  paymentState,
  projectAddress,
  projectOrder,
  currencyOf,
} = require("../lib/orders");

/** Prefix on staff notes the plugin writes, so the merchant can tell them apart. */
const NOTE_PREFIX = "[Support assistant]";

const ORDER_NUMBER = z
  .string()
  .describe(
    "The order number the customer sees, e.g. 100 or #100 (it is the BigCommerce order id).",
  );

/** What the shopper typed to show the order is theirs; matched against the order by the tool. */
const SHOPPER_IDENTITY = {
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
};

/** Refuse once anything may have been packed or shipped. */
function assertPreDispatch(order, shipments, action) {
  const { preDispatch, reason } = dispatchState(order, shipments);
  if (!preDispatch) {
    throw toolError(
      "PRECONDITION",
      `Order #${order.id} can no longer ${action}: ${reason}. Tell the customer, and hand the ` +
        "conversation to the store team if they still need a change.",
    );
  }
}

/** Append a line to the order's staff notes (the PUT replaces the field). */
function appendNote(order, line) {
  const current = typeof order.staff_notes === "string" ? order.staff_notes.trim() : "";
  return [current, `${NOTE_PREFIX} ${line}`].filter(Boolean).join("\n");
}

const ADDRESS_FIELDS = {
  first_name: z.string().optional().describe("Recipient first name."),
  last_name: z.string().optional().describe("Recipient last name."),
  company: z.string().optional().describe("Company, if any."),
  street_1: z.string().optional().describe("Street address, first line."),
  street_2: z.string().optional().describe("Apartment, suite, floor (second line)."),
  city: z.string().optional().describe("City."),
  state: z.string().optional().describe('State or region name, e.g. "California".'),
  zip: z.string().optional().describe("ZIP or postal code."),
  country: z
    .string()
    .optional()
    .describe('Country name, e.g. "United States". Pass it together with country_iso2.'),
  country_iso2: z.string().optional().describe('Two-letter country code, e.g. "US".'),
  phone: z.string().optional().describe("Recipient phone for the carrier."),
};

const EDITABLE = Object.keys(ADDRESS_FIELDS);

function registerOrderTools(server) {
  server.registerTool(
    "bigcommerce_get_order",
    {
      description:
        "Get an order by number: status, payment status, items (with options and quantities " +
        "shipped and refunded), totals, shipments with carrier, tracking number and tracking " +
        "link, delivery address, and a supportSummary (hasShipped, isCancellable, " +
        "addressChangeable, isPaid, refundableAmount). One call answers where-is-my-order, " +
        "status and refund questions. Needs the email or phone the customer gave unless they " +
        "are verified.",
      inputSchema: { order_number: ORDER_NUMBER, ...SHOPPER_IDENTITY },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        const order = await getOrder(args.order_number);
        await assertOrderReadable(order, extra, args);
        return ok(projectOrder(order, await orderDetails(order)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "bigcommerce_update_shipping_address",
    {
      description:
        "Change where an unshipped order is delivered (WRITE). Only for the verified customer " +
        "who placed the order (or staff), and only while nothing has been packed or shipped " +
        "(status Pending, Awaiting Payment, Awaiting Fulfillment or Manual Verification " +
        "Required). Pass only the fields that change; the rest of the address is kept. " +
        "Shipping cost and tax are not recalculated.",
      inputSchema: {
        order_number: ORDER_NUMBER,
        shipping_address_id: z
          .number()
          .int()
          .optional()
          .describe(
            "Which delivery address to change, from bigcommerce_get_order. Only needed when the " +
              "order ships to more than one address.",
          ),
        ...ADDRESS_FIELDS,
      },
      annotations: WRITE,
    },
    async (args, extra) => {
      try {
        const changes = {};
        for (const key of EDITABLE) {
          const value = clean(args[key]);
          if (value) changes[key] = value;
        }
        if (!Object.keys(changes).length) {
          throw toolError("BAD_INPUT", "Pass at least one address field to change.");
        }
        if (changes.country_iso2) {
          if (!/^[a-z]{2}$/i.test(changes.country_iso2)) {
            throw toolError(
              "BAD_INPUT",
              `"${changes.country_iso2}" is not a two-letter country code.`,
            );
          }
          changes.country_iso2 = changes.country_iso2.toUpperCase();
        }
        if (Boolean(changes.country) !== Boolean(changes.country_iso2)) {
          throw toolError(
            "BAD_INPUT",
            "To change the country, pass both country (name) and country_iso2 (two-letter code).",
          );
        }

        assertMayChangeOrders(extra);
        const order = await getOrder(args.order_number);
        await assertOrderOwner(order, extra);
        const [shipments, addresses] = await Promise.all([
          bcListV2(`/v2/orders/${order.id}/shipments`, { limit: 250 }),
          bcListV2(`/v2/orders/${order.id}/shipping_addresses`, { limit: 250 }),
        ]);
        assertPreDispatch(order, shipments, "have its delivery address changed");
        if (!addresses.length) {
          throw toolError(
            "PRECONDITION",
            `Order #${order.id} has no delivery address (digital goods or store pickup).`,
          );
        }
        let current;
        if (args.shipping_address_id !== undefined) {
          current = addresses.find((a) => Number(a.id) === Number(args.shipping_address_id));
          if (!current) {
            throw toolError(
              "BAD_INPUT",
              `Order #${order.id} has no delivery address ${args.shipping_address_id}. Valid ids: ` +
                addresses.map((a) => a.id).join(", "),
            );
          }
        } else if (addresses.length > 1) {
          throw toolError(
            "BAD_INPUT",
            `Order #${order.id} ships to ${addresses.length} addresses. Ask which one, then pass ` +
              "its shipping_address_id from bigcommerce_get_order.",
            { details: { addresses: addresses.map(projectAddress) } },
          );
        } else {
          current = addresses[0];
        }

        const body = {};
        for (const key of [...EDITABLE, "email"]) {
          const value = key in changes ? changes[key] : current[key];
          if (value !== undefined && value !== null) body[key] = value;
        }
        const missing = ["first_name", "street_1", "city", "zip", "country_iso2"].filter(
          (key) => !clean(body[key]),
        );
        if (missing.length) {
          throw toolError(
            "BAD_INPUT",
            `The new address is incomplete; ask the customer for: ${missing.join(", ")}.`,
          );
        }

        const updated = await bcApi(
          "PUT",
          `/v2/orders/${order.id}/shipping_addresses/${encodeURIComponent(current.id)}`,
          { body },
        );
        const address = projectAddress(updated && updated.id ? updated : { ...current, ...body });
        return ok({
          orderNumber: order.id,
          shippingAddress: address,
          detail:
            "The delivery address changed. BigCommerce does not recalculate shipping cost or tax " +
            "for an address change; if the new address is in another region, tell the store team.",
          summary:
            `Order #${order.id} will now ship to ` +
            [address.street1, address.city, address.zip, address.countryIso2]
              .filter(Boolean)
              .join(", ") +
            ".",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "bigcommerce_cancel_order",
    {
      description:
        "Cancel an order that has not been packed or shipped (WRITE, held for approval). Only " +
        "for the verified customer who placed it (or staff), and only while its status is " +
        "Pending, Awaiting Payment, Awaiting Fulfillment or Manual Verification Required with " +
        "no shipment. Sets the status to Cancelled and records the reason in the staff notes. " +
        "Cancelling does not refund a paid order: refund it with bigcommerce_create_refund.",
      inputSchema: {
        order_number: ORDER_NUMBER,
        reason: z
          .string()
          .min(3)
          .max(500)
          .describe("Why the order is cancelled, in a short sentence (saved in the staff notes)."),
      },
      annotations: DESTRUCTIVE,
    },
    async (args, extra) => {
      try {
        assertMayChangeOrders(extra);
        const order = await getOrder(args.order_number);
        await assertOrderOwner(order, extra);
        if (Number(order.status_id) === STATUS.CANCELLED) {
          throw toolError("PRECONDITION", `Order #${order.id} is already cancelled.`);
        }
        const shipments = await bcListV2(`/v2/orders/${order.id}/shipments`, { limit: 250 });
        assertPreDispatch(order, shipments, "be cancelled");

        const updated = await bcApi("PUT", `/v2/orders/${order.id}`, {
          body: {
            status_id: STATUS.CANCELLED,
            staff_notes: appendNote(
              order,
              `Cancelled at the customer's request: ${args.reason.trim()}`,
            ),
          },
        });
        const payment = paymentState(order);
        const currency = currencyOf(order);
        return ok({
          status: "CANCELLED",
          orderNumber: order.id,
          orderStatus: updated?.status || "Cancelled",
          moneyMovedByThisCall: false,
          detail: payment.isPaid
            ? `The order was paid (${payment.remaining.toFixed(2)} ${currency || ""} not yet ` +
              "refunded). Cancelling does not refund it: if the customer should get their money " +
              "back, use bigcommerce_calculate_refund and then bigcommerce_create_refund."
            : "No payment had been captured, so nothing needs refunding.",
          summary: `Order #${order.id} is cancelled.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerOrderTools, ORDER_NUMBER, SHOPPER_IDENTITY, NOTE_PREFIX, appendNote };
