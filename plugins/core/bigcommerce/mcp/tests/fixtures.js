/**
 * Test fixtures: env for the client, a BigCommerce order shaped like the
 * documented V2 payloads, and a fetch route table for one order.
 */

process.env.BIGCOMMERCE_STORE_HASH = "abc123xyz0";
process.env.BIGCOMMERCE_ACCESS_TOKEN = "tok";
process.env.BIGCOMMERCE_RETRY_BASE_MS = "0";

const BASE = "/stores/abc123xyz0";

function makeOrder(overrides = {}) {
  return {
    id: 100,
    customer_id: 0,
    date_created: "Tue, 05 Mar 2024 10:00:00 +0000",
    date_shipped: "",
    status_id: 11,
    status: "Awaiting Fulfillment",
    payment_status: "captured",
    payment_method: "Credit Card",
    subtotal_inc_tax: "90.0000",
    shipping_cost_inc_tax: "10.0000",
    total_tax: "0.0000",
    discount_amount: "0.0000",
    coupon_discount: "0.0000",
    total_inc_tax: "100.0000",
    refunded_amount: "0.0000",
    items_total: 2,
    items_shipped: 0,
    currency_code: "USD",
    default_currency_code: "USD",
    staff_notes: "VIP customer",
    ip_address: "203.0.113.9",
    is_deleted: false,
    billing_address: {
      first_name: "Ana",
      last_name: "Silva",
      email: "ana@example.com",
      phone: "+1 415 555 0101",
      street_1: "1 Billing St",
      city: "San Francisco",
      zip: "94105",
      country_iso2: "US",
    },
    ...overrides,
  };
}

function makeProducts() {
  return [
    {
      id: 501,
      order_id: 100,
      product_id: 77,
      variant_id: 701,
      order_address_id: 9,
      name: "Hoodie",
      name_customer: "Hoodie",
      sku: "HOOD-BL-M",
      quantity: 1,
      quantity_shipped: 0,
      quantity_refunded: 0,
      price_inc_tax: "60.0000",
      total_inc_tax: "60.0000",
      base_cost_price: "12.0000",
      product_options: [{ display_name: "Size", display_value: "M" }],
    },
    {
      id: 502,
      order_id: 100,
      product_id: 78,
      variant_id: 702,
      order_address_id: 9,
      name: "Cap",
      sku: "CAP-1",
      quantity: 1,
      quantity_shipped: 0,
      quantity_refunded: 0,
      price_inc_tax: "30.0000",
      total_inc_tax: "30.0000",
      product_options: [],
    },
  ];
}

function makeAddress(overrides = {}) {
  return {
    id: 9,
    order_id: 100,
    first_name: "Ana",
    last_name: "Silva",
    company: "",
    street_1: "10 Old Road",
    street_2: "",
    city: "Oakland",
    state: "California",
    zip: "94607",
    country: "United States",
    country_iso2: "US",
    phone: "+1 415 555 0101",
    email: "ana@example.com",
    shipping_method: "Flat Rate",
    ...overrides,
  };
}

function makeShipment(overrides = {}) {
  return {
    id: 31,
    order_id: 100,
    order_address_id: 9,
    date_created: "Wed, 06 Mar 2024 12:00:00 +0000",
    tracking_number: "1Z999",
    tracking_carrier: "ups",
    shipping_provider_display_name: "UPS",
    shipping_method: "Ground",
    tracking_link: "",
    generated_tracking_link: "https://track.example/1Z999",
    merchant_shipping_cost: "4.00",
    items: [{ order_product_id: 501, product_id: 77, quantity: 1 }],
    ...overrides,
  };
}

/**
 * Routes for one order: GET order, products, shipments, shipping addresses.
 * Extra routes go first so a test can override any of them.
 */
function orderRoutes(order, { shipments = [], addresses = [makeAddress()], extra = [] } = {}) {
  return [
    ...extra,
    { method: "GET", path: `${BASE}/v2/orders/${order.id}`, reply: () => order },
    { method: "GET", path: `${BASE}/v2/orders/${order.id}/products`, reply: () => makeProducts() },
    { method: "GET", path: `${BASE}/v2/orders/${order.id}/shipments`, reply: () => shipments },
    {
      method: "GET",
      path: `${BASE}/v2/orders/${order.id}/shipping_addresses`,
      reply: () => addresses,
    },
  ];
}

module.exports = { BASE, makeOrder, makeProducts, makeAddress, makeShipment, orderRoutes };
