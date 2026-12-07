/**
 * Hotmart API fixtures, shaped like the examples in developers.hotmart.com.
 */

process.env.HOTMART_CLIENT_ID = "client-id";
process.env.HOTMART_CLIENT_SECRET = "client-secret";
process.env.HOTMART_BASIC_TOKEN = "Basic YmFzaWM=";
process.env.HOTMART_SANDBOX = "false";

const DAY = 86400000;
const NOW = Date.now();

/** A sales/history item for Ana. `over` patches the purchase object. */
function sale(over = {}, top = {}) {
  return {
    product: { name: "Excel do Zero ao Avançado", id: 2125812 },
    buyer: { name: "Ana Souza", ucode: "B-1", email: "ana@example.com" },
    producer: { name: "Escola X", ucode: "P-1" },
    purchase: {
      transaction: "HP12455690122399",
      order_date: NOW - 3 * DAY,
      approved_date: NOW - 3 * DAY,
      status: "APPROVED",
      recurrency_number: 1,
      is_subscription: false,
      commission_as: "PRODUCER",
      price: { value: 197, currency_code: "BRL" },
      payment: { method: "CREDIT_CARD_VISA", installments_number: 1, type: "CREDIT_CARD" },
      warranty_expire_date: NOW + 4 * DAY,
      offer: { payment_mode: "UNIQUE_PAYMENT", code: "k2pasun0" },
      hotmart_fee: { total: 20, fixed: 1, currency_code: "BRL", base: 197, percentage: 9.9 },
      ...over,
    },
    ...top,
  };
}

function subscription(over = {}) {
  return {
    subscriber_code: "ABC12DEF",
    subscription_id: 123456,
    status: "ACTIVE",
    accession_date: Math.floor((NOW - 60 * DAY) / 1000),
    request_date: Math.floor((NOW - 60 * DAY) / 1000),
    date_next_charge: NOW + 10 * DAY,
    trial: false,
    transaction: "HP16616613605324",
    plan: { name: "Mensal", id: 726420, recurrency_period: 30 },
    product: { id: 3000001, name: "Clube do Excel", ucode: "prod-ucode" },
    price: { value: 49.9, currency_code: "BRL" },
    subscriber: { name: "Ana Souza", email: "ana@example.com", ucode: "S-1" },
    ...over,
  };
}

const TOKEN_ROUTE = {
  method: "POST",
  path: "/security/oauth/token",
  reply: () => ({ access_token: "tok-1", token_type: "bearer", expires_in: 172799 }),
};

const page = (items) => ({ items, page_info: { results_per_page: items.length } });

/** Sales history answering per transaction_status / transaction from `sales`. */
function historyRoute(sales) {
  return {
    path: "/payments/api/v1/sales/history",
    reply: ({ query }) => {
      const tx = query.get("transaction");
      const status = query.get("transaction_status");
      const email = query.get("buyer_email");
      return page(
        sales.filter(
          (s) =>
            (!tx || s.purchase.transaction === tx) &&
            (!status || s.purchase.status === status) &&
            (!email || s.buyer.email === email),
        ),
      );
    },
  };
}

function subscriptionsRoute(subs) {
  return {
    path: "/payments/api/v1/subscriptions",
    reply: ({ query }) =>
      page(
        subs.filter(
          (s) =>
            (!query.get("subscriber_email") || s.subscriber.email === query.get("subscriber_email")) &&
            (!query.get("subscriber_code") || s.subscriber_code === query.get("subscriber_code")) &&
            (!query.get("transaction") || s.transaction === query.get("transaction")),
        ),
      ),
  };
}

module.exports = { DAY, NOW, sale, subscription, page, TOKEN_ROUTE, historyRoute, subscriptionsRoute };
