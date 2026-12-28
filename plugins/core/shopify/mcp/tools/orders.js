// tools/orders.js — Shopify Admin GraphQL MCP tools for orders (API version 2026-04).
// Registrar: registerOrderTools. Design: reads are rich (one call answers the whole
// support flow), writes are narrow (server-side bounds, not prompt-level guidance).

const { z } = require("zod");
const { shopifyGql } = require("../lib/client");
const { staleTracking, stalestShipment } = require("@hay/plugin-sdk/stale-tracking");
const { readReturnInstructions } = require("@hay/plugin-sdk/return-instructions");
const { orderNotFoundError } = require("@hay/plugin-sdk/marketplace-orders");
const {
  callerIdentity,
  lookupFor,
  assertOwnsRecord,
  ownsRecord,
  matchIdentity,
  hasIdentity,
  NOT_VERIFIED,
} = require("@hay/plugin-sdk/identity");
const { contactsOf } = require("./customers");
const {
  ok,
  fail,
  toolError,
  unwrapConnection,
  pageInfo,
  toGid,
  assertNoUserErrors,
  searchTerm,
} = require("../lib/format");

// Shared field set for single-order reads. Precomputes everything the support
// playbooks branch on (refund eligibility, cancellability, delivery) so the agent
// needs one call, not four. Verified against 2026-04 docs: refundable,
// netPaymentSet, totalRefundedSet, cancelledAt, closedAt, Fulfillment.deliveredAt
// all exist; there is NO Order.cancelable field.
const ORDER_SUPPORT_FIELDS = `
  id
  name
  email
  phone
  createdAt
  cancelledAt
  closedAt
  displayFinancialStatus
  displayFulfillmentStatus
  returnStatus
  refundable
  note
  totalPriceSet { shopMoney { amount currencyCode } }
  totalRefundedSet { shopMoney { amount currencyCode } }
  netPaymentSet { shopMoney { amount currencyCode } }
  shippingAddress {
    address1
    address2
    city
    provinceCode
    zip
    countryCode
    firstName
    lastName
    phone
    company
  }
  customer { id displayName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }
  fulfillments(first: 10) {
    status
    displayStatus
    createdAt
    deliveredAt
    estimatedDeliveryAt
    trackingInfo { number url company }
    events(first: 1, sortKey: HAPPENED_AT, reverse: true) {
      edges { node { happenedAt status } }
    }
  }
  lineItems(first: 100) {
    edges { node { id title quantity sku } }
  }
  sourceName
  tags
  customAttributes { key value }
  paymentGatewayNames
  transactions(first: 20) {
    id
    kind
    status
    gateway
    formattedGateway
    paymentId
    processedAt
    amountSet { shopMoney { amount currencyCode } }
  }
  refunds(first: 20) {
    id
    createdAt
    note
    totalRefundedSet { shopMoney { amount currencyCode } }
  }
`;

// D10-1: payment and source fields, verified against 2026-04 docs (OrderTransaction
// and Refund need only read_orders). sourceName ("web", "pos", an app or ERP name)
// and tags tell a marketplace order synced in by an ERP apart from a storefront one.
function paymentFields(order) {
  const money = (set) => (set && set.shopMoney) || null;
  return {
    sourceName: order.sourceName ?? null,
    tags: order.tags || [],
    customAttributes: order.customAttributes || [],
    paymentGatewayNames: order.paymentGatewayNames || [],
    transactions: (order.transactions || []).map(({ amountSet, ...t }) => ({
      ...t,
      amount: money(amountSet),
    })),
    refunds: (order.refunds || []).map(({ totalRefundedSet, ...r }) => ({
      ...r,
      totalRefunded: money(totalRefundedSet),
    })),
  };
}

// The store's country, to tell domestic from international shipments (D6-9).
const SHOP_COUNTRY = "shop { billingAddress { countryCodeV2 } }";
const shopCountry = (data) => data?.shop?.billingAddress?.countryCodeV2 ?? null;

// Fulfillment statuses under which changing the shipping address still makes
// sense — nothing has left the warehouse yet.
const PRE_DISPATCH_STATUSES = new Set(["UNFULFILLED", "SCHEDULED", "ON_HOLD"]);

// Fulfillment.status values that mean the shipment did NOT happen. Anything else
// (SUCCESS, or the deprecated OPEN / PENDING) means items are out of the door.
const VOID_FULFILLMENT_STATUSES = new Set(["CANCELLED", "ERROR", "FAILURE"]);

/**
 * Why an order can't be cancelled before dispatch, or null if it can.
 * Needs `name cancelledAt displayFulfillmentStatus fulfillments { status displayStatus }`.
 * Shopify's own orderCancel checks stay the backstop; this guard makes the rule
 * explicit and refuses before a request reaches Shopify, like the other platforms.
 */
function cancelBlocker(order) {
  if (order.cancelledAt) {
    return { reason: "ALREADY_CANCELLED", message: `Order ${order.name} is already cancelled.` };
  }
  const shipped = (order.fulfillments || []).filter(
    (f) => !VOID_FULFILLMENT_STATUSES.has(f.status),
  );
  if (shipped.length > 0) {
    return {
      reason: "ALREADY_SHIPPED",
      message:
        `Order ${order.name} has already shipped, so it can't be cancelled. ` +
        "Offer a return once it arrives, or hand the conversation to the store team.",
      fulfillmentStatuses: shipped.map((f) => f.displayStatus || f.status),
    };
  }
  if (!PRE_DISPATCH_STATUSES.has(order.displayFulfillmentStatus)) {
    return {
      reason: "FULFILLMENT_IN_PROGRESS",
      message:
        `Order ${order.name} is already being fulfilled (${order.displayFulfillmentStatus}), ` +
        "so it can't be cancelled here. Hand the conversation to the store team.",
      displayFulfillmentStatus: order.displayFulfillmentStatus,
    };
  }
  return null;
}

/**
 * The refund choice a cancel makes when the agent does not pass one: refund to
 * the original payment only when the order is unfulfilled and fully paid with a
 * single payment method, where that is plainly what the shopper expects. Null
 * otherwise: split payments, partial payments or partial fulfilment need an
 * explicit choice. Needs `displayFulfillmentStatus displayFinancialStatus paymentGatewayNames`.
 */
function defaultCancelRefund(order) {
  const singleMethod = (order.paymentGatewayNames || []).length === 1;
  return order.displayFulfillmentStatus === "UNFULFILLED" &&
    order.displayFinancialStatus === "PAID" &&
    singleMethod
    ? true
    : null;
}

/**
 * Flatten line items and add a derived support summary. `isCancellable` uses the
 * same pre-dispatch guard as shopify_cancel_order (Shopify exposes no cancelable
 * field); `orderCancel` remains the final word via its userErrors.
 */
/**
 * D6-9 stale flag over the shipments still on their way: days since the latest
 * carrier event (Fulfillment.events), else since the fulfillment was created.
 */
function orderStaleTracking(order, originCountry, now) {
  const inTransit = (order.fulfillments || []).filter(
    (f) =>
      !VOID_FULFILLMENT_STATUSES.has(f.status) && !f.deliveredAt && f.displayStatus !== "DELIVERED",
  );
  const results = inTransit.map((f) =>
    staleTracking({
      shippedAt: f.createdAt || null,
      lastEventAt: unwrapConnection(f.events)[0]?.happenedAt || null,
      originCountry,
      destinationCountry: order.shippingAddress?.countryCode,
      now,
    }),
  );
  return (
    stalestShipment(results) ||
    staleTracking({ shippedAt: null, originCountry, destinationCountry: null, now })
  );
}

/**
 * Gate for reads that return an order with its PII (email, phone, name, address).
 * Runs in the tool, on the fetched order, before anything is returned: the caller
 * must be staff, the verified customer core sent (matching the order), or the
 * shopper must have given an email/phone that matches the order. Otherwise it
 * throws a PII-free error — never echo anything from `order` here.
 */
function assertOrderAccess(order, identity, given) {
  const onOrder = {
    emails: [order.email, order.customer?.defaultEmailAddress?.emailAddress],
    phones: [
      order.phone,
      order.shippingAddress?.phone,
      order.customer?.defaultPhoneNumber?.phoneNumber,
    ],
  };
  if (ownsRecord(identity, onOrder)) return;
  if (!hasIdentity(given)) {
    throw toolError(
      "PRECONDITION",
      "Ask the customer for the email or phone used on the order first; order details are " +
        "only returned after it matches.",
      { details: { reason: "IDENTITY_REQUIRED" } },
    );
  }
  if (!matchIdentity(onOrder, given)) {
    throw toolError(
      "PRECONDITION",
      "The email/phone given does not match this order. No order details can be shared; do " +
        "not reveal or hint at any email, phone, name or address on the order. Ask the " +
        "customer to confirm the email used at checkout, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
}

/**
 * Gate for tools that change an order: the same rule as assertOrderAccess, run
 * on the order's contacts before anything is changed. Staff skip the lookup.
 */
async function assertOrderCallerAccess(orderGid, args, extra) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return;
  const data = await shopifyGql(
    `query OrderContacts($id: ID!) {
      order(id: $id) {
        email
        phone
        shippingAddress { phone }
        customer { defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }
      }
    }`,
    { id: orderGid },
  );
  if (!data.order) throw await orderNotFound(args.order_id, identity);
  assertOrderAccess(data.order, identity, args);
}

const SHOPPER_EMAIL = z.string().optional().describe("Email the customer gave you for this order.");
const SHOPPER_PHONE = z.string().optional().describe("Phone the customer gave you for this order.");

function enrichOrder(order, originCountry = null, now = Date.now()) {
  if (!order) return null;
  const deliveredAt =
    (order.fulfillments || [])
      .map((f) => f.deliveredAt)
      .filter(Boolean)
      .sort()
      .pop() || null;

  return {
    ...order,
    ...paymentFields(order),
    fulfillments: (order.fulfillments || []).map(({ events, ...f }) => ({
      ...f,
      lastEvent: unwrapConnection(events)[0] ?? null,
    })),
    lineItems: unwrapConnection(order.lineItems),
    supportSummary: {
      isCancellable: cancelBlocker(order) === null,
      isRefundable: !!order.refundable,
      // Net payment = captured minus already refunded; the hard ceiling for refunds.
      remainingRefundable: order.netPaymentSet ? order.netPaymentSet.shopMoney : null,
      deliveredAt,
      addressChangeable: PRE_DISPATCH_STATUSES.has(order.displayFulfillmentStatus),
      tracking: orderStaleTracking(order, originCountry, now),
      // D6-13: the merchant's "How to return" text (null = hand return questions off).
      returnInstructions: readReturnInstructions(),
    },
  };
}

/**
 * Build an actionable not-found error for an order lookup. The most common
 * mistake is passing a Customer id where an Order id belongs (both are bare
 * numbers), so for staff probe for that and name it explicitly — a bare "not
 * found" strands the agent with no recovery path. Shoppers only get the generic
 * message: the probe reads a customer's name.
 */
async function orderNotFound(rawId, identity) {
  if (identity?.trust === "staff") {
    const probeId = toGid("Customer", String(rawId).split("/").pop());
    try {
      const probe = await shopifyGql(
        `query ProbeCustomer($id: ID!) { customer(id: $id) { id displayName } }`,
        { id: probeId },
      );
      if (probe.customer) {
        return toolError(
          "NOT_FOUND",
          `No order with id ${rawId} — that id belongs to customer ` +
            `"${probe.customer.displayName}". Their recent orders (with order ids) are in the ` +
            "recentOrders field of shopify_find_customer / shopify_get_customer.",
        );
      }
    } catch {
      // Probe is best-effort; fall through to the generic message.
    }
  }
  return orderNotFoundError(
    rawId,
    `Order ${rawId} not found. Get a valid order id from the recentOrders field of ` +
      'shopify_find_customer / shopify_get_customer, or use shopify_get_order_by_name ("#1001").',
  );
}

/**
 * True when the app was not granted read_all_orders: Shopify then only returns
 * orders from the last 60 days, so "not found" may just mean "older". Best-effort.
 */
async function lacksAllOrdersAccess() {
  try {
    const data = await shopifyGql(
      "query AppScopes { currentAppInstallation { accessScopes { handle } } }",
      {},
    );
    const scopes = data.currentAppInstallation?.accessScopes ?? [];
    return !scopes.some((scope) => scope.handle === "read_all_orders");
  } catch {
    return false;
  }
}

const OLDER_THAN_60_DAYS =
  " Shopify only lets this app see orders from the last 60 days, so an older order can " +
  "exist and still not be found: do not tell the customer it does not exist; hand the " +
  "conversation to the team.";

function registerOrderTools(server) {
  server.tool(
    "shopify_get_order",
    "Requires the email or phone the customer gave for the order (not needed for a verified " +
      "customer's own order); if it does not match, nothing about the order is returned. " +
      "Get an order with line items, totals, shipping address, tracking, payment transactions " +
      "(gateway, kind, status, paymentId), refunds with dates, sourceName, tags, custom " +
      "attributes, and a supportSummary (isCancellable, isRefundable, remainingRefundable, " +
      "deliveredAt, addressChangeable, tracking: isStale/daysSinceLastUpdate/staleReason).",
    {
      order_id: z.string().describe("Order GID (gid://shopify/Order/123) or bare numeric id."),
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
    },
    async (args, extra) => {
      try {
        const id = toGid("Order", args.order_id);
        const QUERY = `
          query GetOrder($id: ID!) {
            order(id: $id) { ${ORDER_SUPPORT_FIELDS} }
            ${SHOP_COUNTRY}
          }
        `;
        const data = await shopifyGql(QUERY, { id });
        if (!data.order) throw await orderNotFound(args.order_id, callerIdentity(extra));
        assertOrderAccess(data.order, callerIdentity(extra), args);
        return ok(enrichOrder(data.order, shopCountry(data)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "shopify_get_order_by_name",
    'Look up an order by its human-readable name (e.g. "#1001"). Returns the same enriched ' +
      "shape as shopify_get_order, including the supportSummary. " +
      "Requires the email or phone the customer gave for the order; if it does not match, " +
      "nothing about the order is returned.",
    {
      name: z.string().describe('Order name including any prefix, e.g. "#1001".'),
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
    },
    async (args, extra) => {
      try {
        // OrderIdentifierInput has no `name` field (only id / customId), so look
        // an order up by its name via the orders search query. Verified 2026-04.
        const QUERY = `
          query GetOrderByName($query: String!) {
            orders(first: 1, query: $query) {
              edges { node { ${ORDER_SUPPORT_FIELDS} } }
            }
            ${SHOP_COUNTRY}
          }
        `;
        // Customers often type "1005" for "#1005": try the prefixed name first.
        const raw = args.name.trim();
        const candidates = raw.startsWith("#") ? [raw] : [`#${raw}`, raw];
        let data;
        let first;
        for (const name of candidates) {
          data = await shopifyGql(QUERY, { query: searchTerm("name", name) });
          first = unwrapConnection(data.orders)[0];
          if (first) break;
        }
        if (!first) {
          const older = await lacksAllOrdersAccess();
          throw orderNotFoundError(
            args.name,
            `No order named "${args.name}" found. Order names usually include the "#" prefix ` +
              '(e.g. "#1001"); or find the order via the customer\'s recentOrders.' +
              (older ? OLDER_THAN_60_DAYS : ""),
          );
        }
        assertOrderAccess(first, callerIdentity(extra), args);
        return ok(enrichOrder(first, shopCountry(data)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "shopify_list_customer_orders",
    "List a customer's orders, most recent first.",
    {
      customer_id: z
        .string()
        .describe("Customer GID, bare numeric id, or the customer's email address."),
      limit: z.number().int().optional().describe("Max orders to return (default 10)."),
    },
    async (args, extra) => {
      try {
        const identity = callerIdentity(extra);
        if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
        let id;
        if (args.customer_id.includes("@")) {
          const { email } = lookupFor(identity, { email: args.customer_id.trim() });
          const FIND = `
            query FindCustomerByEmail($query: String!) {
              customers(first: 1, query: $query) { edges { node { id } } }
            }
          `;
          const found = await shopifyGql(FIND, { query: searchTerm("email", email) });
          const customer = unwrapConnection(found.customers)[0];
          if (!customer) {
            throw toolError("NOT_FOUND", `No customer with the email ${args.customer_id}.`);
          }
          id = customer.id;
        } else {
          id = toGid("Customer", args.customer_id);
        }
        const first = args.limit ?? 10;
        const QUERY = `
          query ListCustomerOrders($id: ID!, $first: Int!) {
            customer(id: $id) {
              defaultEmailAddress { emailAddress }
              defaultPhoneNumber { phoneNumber }
              orders(first: $first, sortKey: CREATED_AT, reverse: true) {
                edges {
                  node {
                    id
                    name
                    createdAt
                    displayFinancialStatus
                    displayFulfillmentStatus
                    totalPriceSet { shopMoney { amount currencyCode } }
                  }
                }
              }
            }
          }
        `;
        const data = await shopifyGql(QUERY, { id, first });
        if (!data.customer) {
          throw toolError(
            "NOT_FOUND",
            `Customer ${args.customer_id} not found; get a valid customer id from ` +
              "shopify_find_customer (email/phone).",
          );
        }
        assertOwnsRecord(identity, contactsOf(data.customer));
        const conn = data.customer.orders;
        return ok({ items: unwrapConnection(conn), pageInfo: pageInfo(conn) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  // NOTE: no broad order-search tool on purpose. A customer-facing agent must only
  // see orders belonging to the verified customer (shopify_list_customer_orders
  // checks the identity core sends with the call); a store-wide search is a
  // data-exposure vector under prompt injection.

  server.tool(
    "shopify_update_order_shipping_address",
    "Update the shipping address of an order that has not been dispatched (WRITE). " +
      "Refuses if any items are already fulfilled or in progress — this changes where " +
      "the ORDER ships, unlike editing the customer's profile address.",
    {
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
      order_id: z.string().describe("Order GID or bare numeric id."),
      address: z
        .object({
          address1: z.string().optional(),
          address2: z.string().optional(),
          city: z.string().optional(),
          provinceCode: z
            .string()
            .optional()
            .describe('Province/state code, e.g. "CA". (province by name is deprecated).'),
          countryCode: z
            .string()
            .optional()
            .describe('ISO country code, e.g. "US". (country by name is deprecated).'),
          zip: z.string().optional(),
          firstName: z.string().optional(),
          lastName: z.string().optional(),
          phone: z.string().optional(),
          company: z.string().optional(),
        })
        .describe("New shipping address; overwrites the order's existing shipping address."),
    },
    async (args, extra) => {
      try {
        const id = toGid("Order", args.order_id);
        await assertOrderCallerAccess(id, args, extra);

        // Server-side bound: only pre-dispatch orders. Once anything shipped, an
        // address change silently does nothing useful and misleads the customer.
        const CHECK = `
          query CheckDispatch($id: ID!) {
            order(id: $id) { id name displayFulfillmentStatus cancelledAt }
          }
        `;
        const check = await shopifyGql(CHECK, { id });
        if (!check.order) throw await orderNotFound(args.order_id, callerIdentity(extra));
        if (check.order.cancelledAt) {
          throw toolError(
            "PRECONDITION",
            `Order ${check.order.name} is cancelled, so its address can't be changed.`,
            { details: { reason: "ALREADY_CANCELLED" } },
          );
        }
        if (!PRE_DISPATCH_STATUSES.has(check.order.displayFulfillmentStatus)) {
          throw toolError(
            "PRECONDITION",
            `Order ${check.order.name} has fulfillment status ` +
              `${check.order.displayFulfillmentStatus}; the shipping address can only be ` +
              "changed before dispatch. Escalate to the merchant/carrier instead.",
            {
              details: {
                reason: "ALREADY_DISPATCHED",
                displayFulfillmentStatus: check.order.displayFulfillmentStatus,
              },
            },
          );
        }

        const MUTATION = `
          mutation UpdateOrderShippingAddress($input: OrderInput!) {
            orderUpdate(input: $input) {
              order {
                id
                name
                shippingAddress {
                  address1 address2 city provinceCode zip countryCode firstName lastName phone company
                }
              }
              userErrors { field message }
            }
          }
        `;
        const data = await shopifyGql(MUTATION, {
          input: { id, shippingAddress: args.address },
        });
        assertNoUserErrors(data.orderUpdate);
        return ok(data.orderUpdate.order);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "shopify_calculate_refund",
    "Calculate the correct refund for an order BEFORE executing it (READ). Returns Shopify's " +
      "suggested amounts (subtotal, tax, shipping, maximum refundable) and the transactions to " +
      "pass to shopify_create_refund. Always call this first; never compute refund math yourself.",
    {
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
      order_id: z.string().describe("Order GID or bare numeric id."),
      refund_line_items: z
        .array(
          z.object({
            lineItemId: z.string().describe("LineItem GID."),
            quantity: z.number().int().describe("Quantity to refund."),
          }),
        )
        .optional()
        .describe("Line items to include; omit with suggest_full_refund for a full refund."),
      refund_shipping: z.boolean().optional().describe("Include shipping in the refund."),
      suggest_full_refund: z
        .boolean()
        .optional()
        .describe("Ask Shopify to suggest a full refund of the remaining balance."),
    },
    async (args, extra) => {
      try {
        const id = toGid("Order", args.order_id);
        await assertOrderCallerAccess(id, args, extra);
        const QUERY = `
          query CalculateRefund(
            $id: ID!
            $refundLineItems: [RefundLineItemInput!]
            $refundShipping: Boolean
            $suggestFullRefund: Boolean
          ) {
            order(id: $id) {
              id
              name
              refundable
              netPaymentSet { shopMoney { amount currencyCode } }
              suggestedRefund(
                refundLineItems: $refundLineItems
                refundShipping: $refundShipping
                suggestFullRefund: $suggestFullRefund
              ) {
                amountSet { shopMoney { amount currencyCode } }
                maximumRefundableSet { shopMoney { amount currencyCode } }
                subtotalSet { shopMoney { amount currencyCode } }
                totalTaxSet { shopMoney { amount currencyCode } }
                refundLineItems {
                  lineItem { id title }
                  quantity
                  subtotalSet { shopMoney { amount currencyCode } }
                  totalTaxSet { shopMoney { amount currencyCode } }
                }
                shipping {
                  amountSet { shopMoney { amount currencyCode } }
                  maximumRefundableSet { shopMoney { amount currencyCode } }
                }
                suggestedTransactions {
                  amountSet { shopMoney { amount currencyCode } }
                  gateway
                  parentTransaction { id }
                }
              }
            }
          }
        `;
        const data = await shopifyGql(QUERY, {
          id,
          refundLineItems: args.refund_line_items ?? null,
          refundShipping: args.refund_shipping ?? null,
          suggestFullRefund: args.suggest_full_refund ?? null,
        });
        if (!data.order) throw await orderNotFound(args.order_id, callerIdentity(extra));
        return ok(data.order);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "shopify_cancel_order",
    "Cancel an order before it ships (WRITE). Optionally restock, refund the payment, and " +
      "notify the customer. Refuses with code PRECONDITION if anything has shipped or is " +
      "being fulfilled, or if the order is already cancelled. Refunds by default only when the " +
      "order is unfulfilled and paid with a single payment method; for any other order you " +
      "must pass refund_to_original_payment yourself, or the call is refused with BAD_INPUT.",
    {
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
      order_id: z.string().describe("Order GID or bare numeric id."),
      reason: z
        .enum(["CUSTOMER", "DECLINED", "FRAUD", "INVENTORY", "OTHER", "STAFF"])
        .describe("Cancellation reason."),
      restock: z.boolean().describe("Whether to restock line items."),
      refund_to_original_payment: z
        .boolean()
        .optional()
        .describe(
          "If true, refund the payment to the original payment method as part of the " +
            "cancellation. If false, nothing is refunded (authorized-only payments are still " +
            "voided by Shopify). If omitted, defaults to true for an unfulfilled order paid " +
            "with a single payment method; for any other order it is required.",
        ),
      notify_customer: z
        .boolean()
        .optional()
        .describe("Whether to notify the customer of the cancellation."),
      staff_note: z.string().optional().describe("Internal staff note for the cancellation."),
    },
    async (args, extra) => {
      try {
        const orderId = toGid("Order", args.order_id);
        await assertOrderCallerAccess(orderId, args, extra);

        // Server-side bound: pre-dispatch only, same rule as the other platforms.
        const CHECK = `
          query CheckCancellable($id: ID!) {
            order(id: $id) {
              id
              name
              cancelledAt
              displayFulfillmentStatus
              displayFinancialStatus
              paymentGatewayNames
              fulfillments(first: 20) { status displayStatus }
            }
          }
        `;
        const check = await shopifyGql(CHECK, { id: orderId });
        if (!check.order) throw await orderNotFound(args.order_id, callerIdentity(extra));
        const blocker = cancelBlocker(check.order);
        if (blocker) {
          const { message, ...details } = blocker;
          throw toolError("PRECONDITION", message, { details });
        }
        const refund = args.refund_to_original_payment ?? defaultCancelRefund(check.order);
        if (refund === null) {
          throw toolError(
            "BAD_INPUT",
            `Order ${check.order.name} is not an unfulfilled order paid with one payment method, ` +
              "so say whether to refund it: pass refund_to_original_payment true or false.",
            {
              details: {
                reason: "REFUND_CHOICE_REQUIRED",
                displayFulfillmentStatus: check.order.displayFulfillmentStatus,
                displayFinancialStatus: check.order.displayFinancialStatus,
                paymentGatewayNames: check.order.paymentGatewayNames || [],
              },
            },
          );
        }

        // Verified 2026-04 (shopify.dev/docs/api/admin-graphql/2026-04/mutations/orderCancel):
        // orderId/reason/restock are required; refundMethod is a nullable
        // OrderCancelRefundMethodInput { originalPaymentMethodsRefund, storeCreditRefund }.
        // The docs don't state what an omitted refundMethod does, so always send an
        // explicit choice rather than rely on an undocumented default.
        const variables = {
          orderId,
          reason: args.reason,
          restock: args.restock,
          refundMethod: { originalPaymentMethodsRefund: refund },
          notify: args.notify_customer ?? null,
          note: args.staff_note ?? null,
        };
        const MUTATION = `
          mutation CancelOrder(
            $orderId: ID!
            $reason: OrderCancelReason!
            $restock: Boolean!
            $refundMethod: OrderCancelRefundMethodInput
            $notify: Boolean
            $note: String
          ) {
            orderCancel(
              orderId: $orderId
              reason: $reason
              restock: $restock
              refundMethod: $refundMethod
              notifyCustomer: $notify
              staffNote: $note
            ) {
              job { id done }
              orderCancelUserErrors { field message code }
              userErrors { field message }
            }
          }
        `;
        const data = await shopifyGql(MUTATION, variables);
        assertNoUserErrors(data.orderCancel, "orderCancelUserErrors");
        assertNoUserErrors(data.orderCancel);
        // orderCancel is async: no userErrors means the cancellation was accepted
        // and WILL complete; job.done=false only means Shopify is still processing.
        // Say so explicitly, or the raw job payload reads as "not done yet".
        return ok({
          status: "CANCELLATION_ACCEPTED",
          detail:
            "Shopify accepted the cancellation and is processing it (async job). " +
            "It is safe to tell the customer the order has been cancelled.",
          ...data.orderCancel,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "shopify_create_refund",
    "Execute a refund for an order (WRITE). Call shopify_calculate_refund first and pass its " +
      "suggested transactions. Bounded server-side: rejects non-refundable orders and amounts " +
      "exceeding the order's remaining refundable balance. Idempotent via idempotency_key (UUID).",
    {
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
      order_id: z.string().describe("Order GID or bare numeric id."),
      note: z.string().optional().describe("Refund note."),
      notify: z.boolean().optional().describe("Whether to notify the customer."),
      refund_line_items: z
        .array(
          z.object({
            lineItemId: z.string().describe("LineItem GID."),
            quantity: z.number().int().describe("Quantity to refund."),
            restockType: z
              .string()
              .optional()
              .describe("Restock type, e.g. RETURN, CANCEL, NO_RESTOCK."),
          }),
        )
        .optional()
        .describe("Line items to refund."),
      shipping_amount: z
        .string()
        .optional()
        .describe("Shipping amount to refund (decimal string)."),
      transactions: z
        .array(
          z.object({
            parentId: z.string().describe("Parent transaction GID."),
            amount: z.string().describe("Amount to refund (decimal string)."),
            gateway: z.string().describe("Payment gateway."),
            kind: z.string().describe("Transaction kind, e.g. REFUND."),
          }),
        )
        .optional()
        .describe("Transactions to process for the refund (from shopify_calculate_refund)."),
      currency: z
        .string()
        .regex(/^[A-Za-z]{3}$/)
        .describe(
          'The order\'s currency code (ISO 4217, e.g. "USD"), as shopify_calculate_refund shows it. The person ' +
            "approving the refund sees the amount in it; a different currency is refused.",
        ),
      idempotency_key: z
        .string()
        .describe("UUID idempotency key; required by Shopify 2026-04 for refund mutations."),
    },
    async (args, extra) => {
      try {
        const orderId = toGid("Order", args.order_id);
        await assertOrderCallerAccess(orderId, args, extra);

        // Server-side bounds — enforced here, not in playbook prose: never refund a
        // non-refundable order, never exceed the remaining refundable balance.
        const CHECK = `
          query CheckRefundable($id: ID!) {
            order(id: $id) {
              id
              name
              refundable
              netPaymentSet { shopMoney { amount currencyCode } }
            }
          }
        `;
        const check = await shopifyGql(CHECK, { id: orderId });
        if (!check.order) throw await orderNotFound(args.order_id, callerIdentity(extra));
        if (!check.order.refundable) {
          throw toolError(
            "PRECONDITION",
            `Order ${check.order.name} is not refundable (already fully refunded or no ` +
              "eligible payment transactions).",
            { details: { reason: "NOT_REFUNDABLE" } },
          );
        }
        const orderCurrency = check.order.netPaymentSet.shopMoney.currencyCode;
        if (args.currency.toUpperCase() !== orderCurrency) {
          throw toolError(
            "BAD_INPUT",
            `Order ${check.order.name} is in ${orderCurrency}, not ${args.currency}. ` +
              `Pass currency "${orderCurrency}".`,
            { details: { reason: "CURRENCY_MISMATCH", currency: orderCurrency } },
          );
        }
        if (args.transactions && args.transactions.length > 0) {
          const requested = args.transactions.reduce((sum, t) => sum + Number(t.amount), 0);
          const remaining = Number(check.order.netPaymentSet.shopMoney.amount);
          if (!Number.isFinite(requested) || requested <= 0) {
            throw toolError(
              "BAD_INPUT",
              `Invalid refund transaction amounts (total ${requested}).`,
            );
          }
          if (requested > remaining + 0.001) {
            throw toolError(
              "PRECONDITION",
              `Refund of ${requested} exceeds the remaining refundable balance of ` +
                `${remaining} ${check.order.netPaymentSet.shopMoney.currencyCode} for order ` +
                `${check.order.name}. Use shopify_calculate_refund to get correct amounts.`,
              { details: { reason: "EXCEEDS_REFUNDABLE", requested, remaining } },
            );
          }
        }

        const input = { orderId };
        if (args.note !== undefined) input.note = args.note;
        if (args.notify !== undefined) input.notify = args.notify;
        if (args.refund_line_items) {
          input.refundLineItems = args.refund_line_items.map((li) => {
            const item = { lineItemId: li.lineItemId, quantity: li.quantity };
            if (li.restockType !== undefined) item.restockType = li.restockType;
            return item;
          });
        }
        if (args.shipping_amount !== undefined) {
          input.shipping = { amount: args.shipping_amount };
        }
        if (args.transactions) {
          input.transactions = args.transactions.map((t) => ({
            parentId: t.parentId,
            amount: t.amount,
            gateway: t.gateway,
            kind: t.kind,
          }));
        }

        // Verified 2026-04: @idempotent(key:) is documented and MANDATORY for refund
        // mutations from this API version (shopify.dev/docs/api/usage/idempotent-requests).
        const MUTATION = `
          mutation CreateRefund($input: RefundInput!, $key: String!) {
            refundCreate(input: $input) @idempotent(key: $key) {
              order { id name }
              refund {
                id
                totalRefundedSet { shopMoney { amount currencyCode } }
              }
              userErrors { field message }
            }
          }
        `;
        const data = await shopifyGql(MUTATION, { input, key: args.idempotency_key });
        assertNoUserErrors(data.refundCreate);
        return ok(data.refundCreate);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "shopify_add_order_note",
    "Add an internal note to an order (WRITE). The text is appended to the order's existing " +
      "note; nothing already there is removed. Not visible to the customer.",
    {
      email: SHOPPER_EMAIL,
      phone: SHOPPER_PHONE,
      order_id: z.string().describe("Order GID or bare numeric id."),
      note: z.string().describe("Text to append to the order's note."),
    },
    async (args, extra) => {
      try {
        const id = toGid("Order", args.order_id);
        await assertOrderCallerAccess(id, args, extra);
        const text = args.note.trim();
        if (!text) throw toolError("BAD_INPUT", "The note is empty.");

        // Shopify has one note field per order and orderUpdate replaces it, so read
        // the current note and append, or a merchant's own note would be wiped.
        const CURRENT = `
          query GetOrderNote($id: ID!) {
            order(id: $id) { id name note }
          }
        `;
        const current = await shopifyGql(CURRENT, { id });
        if (!current.order) throw await orderNotFound(args.order_id, callerIdentity(extra));
        const existing = current.order.note || "";
        // A retried call must not add the same text twice.
        if (existing.trimEnd().endsWith(text)) {
          return ok({
            id: current.order.id,
            note: existing,
            appended: false,
            alreadyPresent: true,
          });
        }
        const note = existing.trim() ? `${existing.trimEnd()}\n\n${text}` : text;

        const MUTATION = `
          mutation AddOrderNote($id: ID!, $note: String!) {
            orderUpdate(input: { id: $id, note: $note }) {
              order { id note }
              userErrors { field message }
            }
          }
        `;
        const data = await shopifyGql(MUTATION, { id, note });
        assertNoUserErrors(data.orderUpdate);
        return ok({ ...data.orderUpdate.order, appended: true });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = {
  registerOrderTools,
  orderNotFound,
  cancelBlocker,
  enrichOrder,
  assertOrderCallerAccess,
  assertOrderAccess,
  SHOPPER_EMAIL,
  SHOPPER_PHONE,
};
