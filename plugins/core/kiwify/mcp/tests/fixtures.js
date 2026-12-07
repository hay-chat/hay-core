/**
 * Kiwify API fixtures shaped like the examples in the public OpenAPI spec
 * (https://docs.kiwify.com.br/api-reference/openapi.json), with fictional people.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY_MS).toISOString();

const ANA = {
  id: "cus-ana",
  name: "Ana Souza",
  email: "ana@example.com",
  cpf: "12345678909",
  mobile: "+5511987654321",
  country: "BR",
  address: { street: "Rua Um", number: "1", city: "São Paulo", state: "SP", zipcode: "01000-000" },
};
const BRUNO = { id: "cus-bruno", name: "Bruno Lima", email: "bruno@example.com", cpf: "98765432100", mobile: "+5521912345678" };

const COURSE = { id: "11111111-1111-4111-8111-111111111111", name: "Curso de Fotografia" };
const CLUB = { id: "22222222-2222-4222-8222-222222222222", name: "Clube do Livro" };

function sale(overrides = {}) {
  return {
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    reference: "9dAQA5a",
    type: "product",
    created_at: daysAgo(3),
    updated_at: daysAgo(3),
    product: COURSE,
    status: "paid",
    payment_method: "pix",
    net_amount: 17730,
    currency: "BRL",
    customer: ANA,
    approved_date: daysAgo(3),
    boleto_url: null,
    card_last_digits: null,
    card_rejection_reason: null,
    card_type: null,
    installments: 1,
    payment: {
      charge_amount: 19700,
      charge_currency: "BRL",
      net_amount: 17730,
      product_base_price: 19700,
      product_base_currency: "BRL",
      fee: 1970,
    },
    refunded_at: null,
    sale_type: "producer",
    ...overrides,
  };
}

const PRODUCTS = [
  {
    id: COURSE.id,
    name: COURSE.name,
    type: "membership",
    currency: "BRL",
    price: 19700,
    status: "active",
    payment_type: "charge",
    offers: [{ id: "of-1", name: "Black Friday", currency: "BRL", price: 14700, active: true }],
    subscriptions: [],
  },
  {
    id: CLUB.id,
    name: CLUB.name,
    type: "membership",
    currency: "BRL",
    price: null,
    status: "active",
    payment_type: "recurring",
    offers: [],
    subscriptions: [
      { id: "plan-1", name: "Mensal", currency: "BRL", price: 2990, frequency: "monthly", trial_days: 7 },
    ],
  },
  {
    id: "33333333-3333-4333-8333-333333333333",
    name: "Ebook Antigo",
    type: "ebook",
    currency: "BRL",
    price: 990,
    status: "inactive",
    payment_type: "charge",
  },
];

const inWindow = (s, query) => {
  const day = s.created_at.slice(0, 10);
  return day >= query.get("start_date") && day <= query.get("end_date");
};

/**
 * Routes for a Kiwify account holding `state.sales`. `state.refundReply`
 * overrides the refund answer; `state.plans` are Parcelado plans.
 */
function kiwifyRoutes(state = {}) {
  const sales = state.sales ?? [sale()];
  return [
    {
      method: "POST",
      path: "/v1/oauth/token",
      reply: (ctx) =>
        state.tokenReply
          ? state.tokenReply(ctx)
          : ctx.form?.client_id === "client-id" && ctx.form?.client_secret === "client-secret"
            ? { access_token: "tok-1", token_type: "Bearer", expires_in: 86400 }
            : { status: 400, body: { error: "auth_error", message: "Invalid client: client is invalid" } },
    },
    {
      path: "/v1/sales",
      reply: (ctx) => {
        if (state.salesReply) return state.salesReply(ctx);
        const pageSize = Number(ctx.query.get("page_size"));
        const page = Number(ctx.query.get("page_number"));
        const rows = sales.filter((s) => inWindow(s, ctx.query));
        return {
          pagination: { count: rows.length, page_number: page, page_size: pageSize },
          data: rows.slice((page - 1) * pageSize, page * pageSize),
        };
      },
    },
    {
      path: /^\/v1\/sales\/[^/]+$/,
      reply: (ctx) => {
        const id = decodeURIComponent(ctx.path.split("/").pop());
        const found = sales.find((s) => s.id === id);
        return found ?? { status: 404, body: { error: "not_found", message: "Sale not found" } };
      },
    },
    {
      method: "POST",
      path: /^\/v1\/sales\/[^/]+\/refund$/,
      reply: (ctx) => (state.refundReply ? state.refundReply(ctx) : { refunded: true }),
    },
    {
      path: "/v1/products",
      reply: () => ({
        pagination: { count: PRODUCTS.length, page_number: 1, page_size: 100 },
        data: PRODUCTS.map(({ offers, subscriptions, ...p }) => p),
      }),
    },
    {
      path: /^\/v1\/products\/[^/]+$/,
      reply: (ctx) => {
        const id = decodeURIComponent(ctx.path.split("/").pop());
        return PRODUCTS.find((p) => p.id === id) ?? { status: 404, body: { message: "not found" } };
      },
    },
    {
      path: "/v1/scheduled-installments",
      reply: () =>
        state.plansReply
          ? state.plansReply()
          : { pagination: { count: (state.plans || []).length }, data: state.plans || [] },
    },
  ];
}

module.exports = { kiwifyRoutes, sale, daysAgo, ANA, BRUNO, COURSE, CLUB, PRODUCTS };
