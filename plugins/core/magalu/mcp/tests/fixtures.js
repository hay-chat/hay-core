/**
 * Fixtures shaped like the documented Magalu responses (ids and people are fake).
 * @see https://developers.magalu.com/docs/apis/orders/ref/seller-v-1-get-order-by-id
 * @see https://developers.magalu.com/docs/apis/sac/ref/sac-v-0-seller-get-ticket
 */

const ORDER_CODE = "1234567890123";
const DELIVERY_ID = "0f6a64a6-0b9e-4c1c-8242-34828585f0dc";
const TICKET_ID = "8f6a64a6-0b9e-4c1c-8242-34828585f0dc";
const PROTOCOL = "202611000001123";
const EMAIL = "ana.souza@example.com";

const brl = (total) => ({ total, normalizer: 100, currency: "BRL" });

function delivery(overrides = {}) {
  return {
    id: DELIVERY_ID,
    code: `${ORDER_CODE}-01`,
    status: "shipped",
    amounts: brl(12990),
    items: [
      {
        info: { name: "Cafeteira Elétrica", sku: "CAF-01" },
        quantity: 1,
        unit_price: { value: 12990, normalizer: 100, currency: "BRL" },
      },
    ],
    shipping: {
      deadline: { limit_date: "2099-12-20", precision: "day", value: 7, workday: true },
      handling_time: { limit_date: "2026-11-12" },
      posting_date: "2026-11-11T14:00:00Z",
      provider: { id: "magalu-entregas", name: "Magalu Entregas" },
      tracking_url: "https://rastreio.example.com/abc",
      recipient: {
        name: "Ana Souza",
        email: EMAIL,
        document_number: "99999999999",
        phones: [{ country_code: "55", area_code: "11", number: "987654321", type: "mobile" }],
        address: { street: "Rua das Flores", number: "10", city: "São Paulo", zipcode: "01000000" },
      },
    },
    ...overrides,
  };
}

function order(overrides = {}) {
  return {
    id: "a7c1d3e5-0000-4000-8000-000000000001",
    code: ORDER_CODE,
    status: "approved",
    purchased_at: "2026-11-10T10:00:00Z",
    approved_at: "2026-11-10T10:05:00Z",
    amounts: { ...brl(13990), freight: brl(1000), discount: brl(0) },
    customer: {
      name: "Ana Souza",
      email: EMAIL,
      document_number: "99999999999",
      birth_date: "1990-01-01",
      phones: [{ country_code: "55", area_code: "11", number: "987654321", type: "mobile" }],
    },
    payments: [
      { method: "pix", description: "Pix", amount: 13990, normalizer: 100, currency: "BRL", installments: 1 },
    ],
    deliveries: [delivery()],
    ...overrides,
  };
}

function ticket(overrides = {}) {
  return {
    id: TICKET_ID,
    protocol: PROTOCOL,
    type: "shipping",
    reason: "delivery_delay",
    status: "waiting_seller",
    closed: false,
    origin: "customer",
    due_date: "2026-11-20T13:42:46",
    created_at: "2026-11-15T10:00:00",
    updated_at: "2026-11-15T10:00:00",
    order: {
      id: "a7c1d3e5-0000-4000-8000-000000000001",
      code: ORDER_CODE,
      delivery: {
        id: DELIVERY_ID,
        items: [{ name: "Cafeteira Elétrica", external_sku: "CAF-01", quantity: 1 }],
        seller: { id: "tenant-1", name: "Loja Teste" },
      },
    },
    ...overrides,
  };
}

const messages = [
  {
    id: "m1",
    message: "Meu pedido está atrasado, quando chega?",
    created_at: "2026-11-15T10:00:00",
    destination: "seller",
    sender: { id: "c1", name: "Ana Souza", type: "customer" },
    moderation: { status: "approved", block_rules: [] },
  },
  {
    id: "m2",
    message: "Lojista, favor responder em até 48h.",
    created_at: "2026-11-15T10:05:00",
    destination: "seller",
    sender: { id: "sac", name: "SAC Magalu", type: "channel" },
    moderation: { status: "not-moderated", block_rules: [] },
  },
  {
    id: "m3",
    message: "Me chama no whats 11 98765-4321",
    created_at: "2026-11-15T11:00:00",
    destination: "customer",
    sender: { id: "s1", name: "Loja Teste", type: "seller", owner: { code: "j.doe", name: "João Interno" } },
    moderation: { status: "rejected", block_rules: ["Dados sensíveis"] },
  },
];

/** Routes for one order (by code) and its open ticket. */
function orderRoutes({ orderOverrides, tickets } = {}) {
  return [
    { path: `/seller/v1/orders/${ORDER_CODE}`, reply: () => order(orderOverrides) },
    { path: "/seller/v0/tickets", reply: () => ({ meta: {}, results: tickets ?? [ticket()] }) },
  ];
}

module.exports = {
  ORDER_CODE,
  DELIVERY_ID,
  TICKET_ID,
  PROTOCOL,
  EMAIL,
  delivery,
  order,
  ticket,
  messages,
  orderRoutes,
};
