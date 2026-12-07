/**
 * Shared fixtures: Appmax response bodies shaped like the documented examples
 * (https://docs.appmax.com.br/api-reference/orders/consultar-pedido and
 * https://docs.appmax.com.br/api-reference/subscriptions/listar-assinaturas),
 * and the verified-customer `_meta` core sends with a tool call.
 */

const { CUSTOMER_META_KEY } = require("@hay/plugin-sdk/identity");

const verified = (email, phone = null) => ({
  _meta: { [CUSTOMER_META_KEY]: { trust: "verified", source: "webchat", email, phone } },
});
const staff = { _meta: { [CUSTOMER_META_KEY]: { trust: "staff" } } };
const anonymous = {};

const tokenRoute = {
  method: "POST",
  path: "/oauth2/token",
  reply: () => ({ access_token: "tok_1", token_type: "Bearer", expires_in: 3600 }),
};

function cardOrder(overrides = {}) {
  return {
    order: {
      id: 3531,
      status: "aprovado",
      total_paid: 8916,
      amounts: { sub_total: 4662, shipping_value: 2738, discount: 0, installment_fee: 1516 },
      created_at: "2026-11-13 14:09:48",
      updated_at: "2026-11-13 14:10:20",
      metadata: { internal_note: "vip-should-never-appear" },
      ...(overrides.order || {}),
    },
    customer: {
      id: 2023,
      name: "Ana Souza",
      email: "ana@example.com",
      document_number: "19100000000",
      ...(overrides.customer || {}),
    },
    payment: {
      method: "creditcard",
      installments: 12,
      installments_amount: 743,
      card: { brand: "visa", number: "400000****0010" },
      paid_at: "2026-11-13 14:10:20",
      ...(overrides.payment || {}),
    },
    refund: overrides.refund || {},
  };
}

function pixOrder(overrides = {}) {
  return cardOrder({
    ...overrides,
    payment: {
      method: "pix",
      installments: undefined,
      installments_amount: undefined,
      card: undefined,
      pix: {
        end_to_end_id: "E09089356202210251208APIcdbe38b4",
        pay_reference: "12150f98e957540ba46b297be99afce971c",
        creation_date: "2026-11-11 09:23:29",
        expiration_date: "2026-11-11 09:53:29",
      },
      paid_at: "2026-11-11 09:30:00",
      ...(overrides.payment || {}),
    },
  });
}

function subscription(overrides = {}) {
  return {
    subscription_id: 10,
    status: "ACTIVE",
    products: [{ name: "Curso de Receitas", price: 199.9, quantity: 1, product_id: 55 }],
    value: 199.9,
    freight_value: 0,
    current_cycle: 3,
    customer: {
      name: "Ana Souza",
      email: "ana@example.com",
      document: "19100000000",
      phone: "11987654321",
      address: { street: "Rua São Bento", number: "111", city: "São Paulo" },
    },
    payment: { payment_info: { brand: "visa", final: "1234", expiration: null } },
    charges: [
      { cycle: 1, order_id: 12346, charged_at: "15/09/2026", value: 199.9, status: "paid" },
      { cycle: 2, order_id: 12400, charged_at: "15/10/2026", value: 199.9, status: "paid" },
    ],
    next_charge_at: "15/12/2026",
    ...overrides,
  };
}

module.exports = {
  verified,
  staff,
  anonymous,
  tokenRoute,
  cardOrder,
  pixOrder,
  subscription,
};
