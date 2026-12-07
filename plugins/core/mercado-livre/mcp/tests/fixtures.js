/**
 * Fixtures shaped like the documented Mercado Livre responses (ids are fake).
 */

const SELLER_ID = 478055419;
const BUYER_ID = 266272126;
const ORDER_ID = "2000003508897196";
const PACK_ID = "2000003508553677";
const SHIPMENT_ID = "41297142475";

const me = { id: SELLER_ID, nickname: "LOJA_TESTE", site_id: "MLB" };

function order(overrides = {}) {
  return {
    id: Number(ORDER_ID),
    date_created: "2026-11-08T17:01:30.000-03:00",
    pack_id: null,
    status: "paid",
    status_detail: null,
    total_amount: 50,
    paid_amount: 50,
    currency_id: "BRL",
    order_items: [
      {
        item: {
          id: "MLB2608564035",
          title: "Camiseta Basica",
          variation_attributes: [{ name: "Tamanho", value_name: "M" }],
          seller_sku: "CAM-M",
        },
        quantity: 1,
        unit_price: 50,
        currency_id: "BRL",
      },
    ],
    payments: [
      {
        id: 21463688923,
        status: "approved",
        status_detail: "accredited",
        payment_method_id: "pix",
        installments: 1,
        total_paid_amount: 50,
        transaction_amount_refunded: 0,
        currency_id: "BRL",
        date_approved: "2026-11-08T17:01:32.000-03:00",
      },
    ],
    shipping: { id: Number(SHIPMENT_ID) },
    tags: ["not_delivered", "paid"],
    context: { channel: "marketplace", site: "MLB", flows: [] },
    buyer: { id: BUYER_ID },
    seller: { id: SELLER_ID },
    ...overrides,
  };
}

function shipment(overrides = {}) {
  return {
    id: Number(SHIPMENT_ID),
    status: "shipped",
    substatus: null,
    tracking_number: "BR123456789",
    tracking_method: "Correios",
    logistic: { mode: "me2", type: "drop_off", direction: "forward" },
    lead_time: {
      shipping_method: { name: "Normal" },
      estimated_delivery_time: { date: "2026-11-14T00:00:00.000-03:00" },
      estimated_delivery_limit: { date: "2026-11-30T00:00:00.000-03:00" },
      estimated_delivery_final: { date: "2026-12-20T00:00:00.000-03:00" },
    },
    destination: {
      receiver_name: "Ana Souza",
      receiver_phone: "11955448822",
      shipping_address: {
        street_name: "Rua das Flores",
        street_number: "123",
        city: { name: "Campinas" },
        state: { name: "São Paulo" },
      },
    },
    ...overrides,
  };
}

function conversation({ status = "active", substatus = null, path, messages = [], total } = {}) {
  return {
    paging: { limit: 25, offset: 0, total: total ?? messages.length },
    conversation_status: {
      path: path || `/packs/${ORDER_ID}/sellers/${SELLER_ID}`,
      status,
      substatus,
      claim_id: null,
    },
    messages,
    seller_max_message_length: 350,
    buyer_max_message_length: 3500,
  };
}

function message(fromId, text, created, overrides = {}) {
  return {
    id: `m-${created}`,
    from: { user_id: fromId },
    to: { user_id: fromId === SELLER_ID ? BUYER_ID : SELLER_ID },
    status: "available",
    text,
    message_date: { created },
    message_moderation: { status: "clean", reason: null },
    ...overrides,
  };
}

function item(overrides = {}) {
  return {
    id: "MLB2608564035",
    site_id: "MLB",
    title: "Camiseta Basica Preta",
    seller_id: SELLER_ID,
    price: 50,
    currency_id: "BRL",
    available_quantity: 7,
    sold_quantity: 30,
    status: "active",
    condition: "new",
    warranty: "Sem garantia",
    permalink: "https://produto.mercadolivre.com.br/MLB-2608564035-camiseta-basica-_JM",
    shipping: { free_shipping: true, logistic_type: "cross_docking" },
    attributes: [
      { id: "BRAND", name: "Marca", value_name: "Hay" },
      { id: "SELLER_SKU", name: "SKU", value_name: "CAM" },
    ],
    variations: [
      {
        id: 174390848694,
        attribute_combinations: [{ name: "Tamanho", value_name: "M" }],
        available_quantity: 3,
        sold_quantity: 10,
        price: 50,
      },
    ],
    ...overrides,
  };
}

function question(overrides = {}) {
  return {
    id: 11436370259,
    seller_id: SELLER_ID,
    item_id: "MLB2608564035",
    status: "UNANSWERED",
    text: "Tem no tamanho G?",
    date_created: "2026-11-20T13:22:01.600-03:00",
    hold: false,
    answer: null,
    from: { id: 419067349 },
    ...overrides,
  };
}

function claim(overrides = {}) {
  return {
    id: 5256749420,
    resource_id: Number(ORDER_ID),
    status: "opened",
    type: "mediations",
    stage: "claim",
    resource: "order",
    reason_id: "PNR3430",
    players: [
      { role: "complainant", type: "buyer", user_id: BUYER_ID },
      {
        role: "respondent",
        type: "seller",
        user_id: SELLER_ID,
        available_actions: [
          { action: "refund", mandatory: false, due_date: "2026-11-25T00:00:00.000-03:00" },
        ],
      },
    ],
    site_id: "MLB",
    date_created: "2026-11-20T08:28:44.000-03:00",
    last_updated: "2026-11-21T05:19:22.000-03:00",
    related_entities: [],
    ...overrides,
  };
}

/** Routes every sale test needs: /users/me, the order, the buyer's public profile. */
function saleRoutes({ orderOverrides, nickname = "ANA_SOUZA" } = {}) {
  return [
    { path: "/users/me", reply: () => me },
    { path: `/orders/${ORDER_ID}`, reply: () => order(orderOverrides) },
    { path: `/users/${BUYER_ID}`, reply: () => ({ id: BUYER_ID, nickname }) },
  ];
}

module.exports = {
  SELLER_ID,
  BUYER_ID,
  ORDER_ID,
  PACK_ID,
  SHIPMENT_ID,
  me,
  order,
  shipment,
  conversation,
  message,
  item,
  question,
  claim,
  saleRoutes,
};
