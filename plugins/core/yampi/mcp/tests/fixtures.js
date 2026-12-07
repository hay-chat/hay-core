/**
 * Test fixtures: env for the client, a Yampi order shaped like the documented
 * webhook / API payloads, and a fetch route table for one order.
 */

process.env.YAMPI_ALIAS = "loja-teste";
process.env.YAMPI_USER_TOKEN = "tok";
process.env.YAMPI_USER_SECRET_KEY = "secret";
process.env.YAMPI_RETRY_BASE_MS = "0";

const BASE = "/v2/loja-teste";

const ts = (date) => ({ date: `${date}.000000`, timezone_type: 3, timezone: "America/Sao_Paulo" });

function makeCustomer(overrides = {}) {
  return {
    id: 77,
    type: "f",
    name: "Ana Souza",
    generic_name: "Ana Souza",
    email: "ana@example.com",
    cpf: "12345678909",
    phone: {
      full_number: "5511912345678",
      area_code: "11",
      number: "912345678",
      formated_number: "(11) 91234-5678",
    },
    token: "customer-secret-token",
    login_url: "https://loja.test/auth/login?token=customer-secret-token",
    created_at: ts("2024-01-01 10:00:00"),
    ...overrides,
  };
}

function pixTransaction(overrides = {}) {
  return {
    id: 501,
    status: "waiting_payment",
    authorized: false,
    captured: false,
    cancelled: false,
    can_be_cancelled: false,
    amount: 199.9,
    buyer_amount: 199.9,
    installments: 1,
    created_at: ts("2026-12-01 12:00:00"),
    payment: { data: { id: 2, alias: "pix", name: "Pix", is_pix: true } },
    ...overrides,
  };
}

function cardTransaction(overrides = {}) {
  return {
    id: 601,
    status: "paid",
    authorized: true,
    captured: true,
    cancelled: false,
    can_be_cancelled: true,
    amount: 199.9,
    buyer_amount: 199.9,
    installments: 3,
    installment_formated: "3x de R$ 66,63",
    truncated_card: "4111********1111",
    holder_document: "12345678909",
    created_at: ts("2026-12-01 12:00:00"),
    captured_at: ts("2026-12-01 12:01:00"),
    payment: {
      data: { id: 1, alias: "credit_card", name: "Cartão de Crédito", is_credit_card: true },
    },
    ...overrides,
  };
}

function billetTransaction(overrides = {}) {
  return {
    id: 701,
    status: "waiting_payment",
    captured: false,
    cancelled: false,
    amount: 199.9,
    billet_url: "https://boleto.test/701",
    billet_barcode: "34191.79001 01043.510047 91020.150008 1 99990000019990",
    billet_date: "2099-12-31",
    created_at: ts("2026-12-01 12:00:00"),
    payment: { data: { id: 3, alias: "billet", name: "Boleto", is_billet: true } },
    ...overrides,
  };
}

function makeOrder(overrides = {}) {
  const {
    status = "waiting_payment",
    transactions = [pixTransaction()],
    customer,
    ...rest
  } = overrides;
  return {
    id: 900,
    merchant_id: 1,
    customer_id: 77,
    number: 1042,
    value_total: 199.9,
    value_products: 180,
    value_discount: 0,
    value_shipment: 19.9,
    delivered: false,
    track_code: null,
    track_url: null,
    shipment_service: "CORREIOS_PAC",
    days_delivery: 7,
    date_delivery: ts("2026-12-10 00:00:00"),
    reorder_url: "https://loja.test/checkout?token=customer-secret-token",
    created_at: ts("2026-12-01 12:00:00"),
    status: { data: { id: 3, alias: status, name: `Status ${status}` } },
    statuses: {
      data: [
        {
          id: 3,
          alias: "waiting_payment",
          name: "Aguardando pagamento",
          created_at: ts("2026-12-01 12:00:00"),
        },
      ],
    },
    customer: { data: makeCustomer(customer) },
    items: {
      data: [
        {
          id: 111,
          product_id: 5555,
          sku_id: 7777,
          item_sku: "CAM-AZ-M",
          quantity: 1,
          price: 180,
          price_cost: 90,
          sku: {
            data: { id: 7777, sku: "CAM-AZ-M", title: "Camiseta Azul M", token: "sku-token" },
          },
        },
      ],
    },
    transactions: { data: transactions },
    shipping_address: {
      data: {
        receiver: "Ana Souza",
        zipcode: "01404000",
        street: "Alameda Campinas",
        number: "1500",
        neighborhood: "Jardim Paulista",
        city: "São Paulo",
        state: "SP",
        country: "BR",
      },
    },
    labels: { data: [] },
    pix: {
      data: { pix_qr_code: "00020126PIXCODE", pix_expiration_date: "2099-12-31 23:59:00" },
    },
    ...rest,
  };
}

const STATUSES = [
  { id: 3, alias: "waiting_payment", name: "Aguardando pagamento" },
  { id: 4, alias: "paid", name: "Pagamento aprovado" },
  { id: 8, alias: "cancelled", name: "Cancelado" },
];

/** Routes for one order: lookups by id and number, plus every write the tools make. */
function orderRoutes(order, { tracking = [], addresses, statuses = STATUSES } = {}) {
  const orderAddresses = addresses ?? [
    { id: 55, order_id: order.id, ...order.shipping_address.data, uf: "SP", zip_code: "01404000" },
  ];
  return [
    {
      method: "GET",
      path: `${BASE}/orders`,
      reply: ({ query }) => ({
        data: query.get("number") === String(order.number) ? [order] : [],
        meta: { pagination: { total: 1, total_pages: 1 } },
      }),
    },
    { method: "GET", path: `${BASE}/orders/${order.id}`, reply: () => ({ data: order }) },
    { method: "GET", path: `${BASE}/checkout/statuses`, reply: () => ({ data: statuses }) },
    {
      method: "GET",
      path: `${BASE}/orders/${order.id}/tracking`,
      reply: () => ({ data: tracking }),
    },
    {
      method: "PUT",
      path: `${BASE}/orders/${order.id}`,
      reply: ({ body }) => ({
        data: {
          ...order,
          status: { data: STATUSES.find((s) => s.id === body.status_id) || order.status.data },
        },
      }),
    },
    {
      method: "GET",
      path: `${BASE}/orders/${order.id}/addresses`,
      reply: () => ({ data: orderAddresses }),
    },
    {
      method: "PUT",
      path: new RegExp(`^${BASE}/orders/${order.id}/addresses/\\d+$`),
      reply: ({ body }) => ({ data: { id: 55, ...body } }),
    },
    {
      method: "POST",
      path: `${BASE}/orders/${order.id}/comments`,
      reply: ({ body }) => ({ data: { id: 321, comments: body.comments } }),
    },
    {
      method: "PUT",
      path: /\/checkout\/transactions\/\d+\/payment\/gateway\/cancel$/,
      reply: () => ({ data: { id: 601, status: "cancelled", cancelled: true } }),
    },
  ];
}

module.exports = {
  BASE,
  ts,
  makeCustomer,
  makeOrder,
  pixTransaction,
  cardTransaction,
  billetTransaction,
  orderRoutes,
  STATUSES,
};
