/**
 * Eduzz API fixtures shaped like the examples in the public OpenAPI spec
 * (https://developers.eduzz.com/api/openapi), with fictional people.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY_MS).toISOString();
const daysAhead = (n) => new Date(Date.now() + n * DAY_MS).toISOString();

const ANA = {
  id: "9001",
  name: "Ana Souza",
  email: "ana@example.com",
  document: "123.456.789-09",
  phone: "+55 11 98765-4321",
  address: { zipCode: "01000-000", street: "Rua Um", number: "1", city: "São Paulo", state: "SP" },
};
const BRUNO = {
  id: "9002",
  name: "Bruno Lima",
  email: "bruno@example.com",
  document: "98765432100",
  phone: "21912345678",
};

const COURSE = { id: "48045", name: "Curso de Marketing Digital", type: "digital", billingType: "single" };
const CLUB = { id: "48046", name: "Clube de Leitura", type: "digital", billingType: "recurrence" };

function sale(overrides = {}) {
  return {
    id: "84512377",
    contractId: null,
    status: "paid",
    total: { currency: "BRL", value: 497 },
    netGain: { currency: "BRL", value: 450 },
    installments: 1,
    currency: "BRL",
    dueDate: daysAgo(3),
    paidAt: daysAgo(3),
    createdAt: daysAgo(3),
    updatedAt: daysAgo(3),
    payment: { method: "pix", detail: "pix", link: "https://chk.eduzz.com/pay/84512377" },
    product: COURSE,
    buyer: ANA,
    offer: { name: "Oferta Base" },
    orderBump: { has: false, isMainSale: true, mainSaleId: null },
    ...overrides,
  };
}

function subscription(overrides = {}) {
  return {
    id: "123456",
    createdAt: daysAgo(40),
    updatedAt: daysAgo(10),
    status: "upToDate",
    firstInvoiceId: "654321",
    isFinite: false,
    isUnlimitedInstallments: false,
    hasNegotiation: false,
    recurrence: {
      startsAt: daysAgo(40),
      nextDueDate: daysAhead(20),
      currentDueDate: daysAgo(10),
      frequency: { type: "monthly", value: 1 },
    },
    charges: { total: 0, current: 2, paid: 2, pending: 0, negotiated: 0 },
    products: [{ id: CLUB.id, title: CLUB.name, hasMembershipFee: false }],
    payment: { price: { currency: "BRL", value: 39.9 }, method: "creditcard", installments: 1 },
    client: {
      name: "Ana Souza",
      email: "ana@example.com",
      phone: { countryCode: "55", areaCode: "11", number: "987654321" },
    },
    ...overrides,
  };
}

const INVOICES = [
  {
    id: "700001",
    subscriptionId: "123456",
    createdAt: daysAgo(40),
    dueDate: daysAgo(40),
    status: "paid",
    payment: { amount: { currency: "BRL", value: 39.9 }, method: "creditcard" },
  },
  {
    id: "700002",
    subscriptionId: "123456",
    createdAt: daysAgo(10),
    dueDate: daysAgo(10),
    status: "paid",
    payment: { amount: { currency: "BRL", value: 39.9 }, method: "creditcard" },
  },
];

const PRODUCTS = [
  {
    id: COURSE.id,
    name: COURSE.name,
    description: "Curso completo de marketing digital.",
    type: "digital",
    status: "active",
    payment: {
      type: "oneTime",
      price: { currency: "BRL", value: 497 },
      methods: { bankslip: true, pix: true, card: true, multipleCards: false },
    },
  },
  {
    id: CLUB.id,
    name: CLUB.name,
    type: "digital",
    status: "active",
    payment: {
      type: "subscription",
      price: { currency: "BRL", value: 39.9 },
      methods: { bankslip: false, pix: true, card: true, multipleCards: false },
    },
  },
  {
    id: "48047",
    name: "Ebook Antigo",
    type: "digital",
    status: "inactive",
    payment: { type: "oneTime", price: { currency: "BRL", value: 19 } },
  },
];

const page = (items) => ({ pages: 1, page: 1, itemsPerPage: 50, totalItems: items.length, items });

/**
 * Routes for the fake Eduzz API. Sales are filtered by buyerEmail/buyerDocument
 * like the real endpoint; subscriptions are looked up by the email in the path.
 */
function eduzzRoutes({
  sales = [sale()],
  subscriptions = [subscription()],
  invoices = INVOICES,
  products = PRODUCTS,
} = {}) {
  const digits = (s) => String(s || "").replace(/\D/g, "");
  return [
    { method: "POST", path: "/oauth/token", reply: () => ({ access_token: "tok-1", token_type: "bearer" }) },
    {
      path: "/myeduzz/v1/sales",
      reply: ({ query }) => {
        const email = query.get("buyerEmail");
        const doc = query.get("buyerDocument");
        const status = query.get("status");
        return page(
          sales.filter(
            (s) =>
              (!email || s.buyer.email.toLowerCase() === email.toLowerCase()) &&
              (!doc || digits(s.buyer.document) === doc) &&
              (!status || s.status === status),
          ),
        );
      },
    },
    {
      path: /^\/myeduzz\/v1\/sales\/\d+$/,
      reply: ({ path }) => {
        const found = sales.find((s) => s.id === path.split("/").pop());
        return found || { status: 404, body: { message: "Venda não encontrada", code: "NOT_FOUND" } };
      },
    },
    {
      path: /^\/myeduzz\/v1\/subscriptions\/customers\/.+$/,
      reply: ({ path }) => {
        const email = decodeURIComponent(path.split("/").pop()).toLowerCase();
        const mine = subscriptions.filter((s) => s.client.email.toLowerCase() === email);
        if (!mine.length) return { status: 404, body: { message: "Cliente não encontrado" } };
        return { name: mine[0].client.name, email, phone: mine[0].client.phone, subscriptions: mine };
      },
    },
    {
      path: /^\/myeduzz\/v1\/subscriptions\/\d+\/invoices$/,
      reply: ({ path }) => ({ items: invoices.filter((i) => i.subscriptionId === path.split("/")[4]) }),
    },
    {
      path: /^\/myeduzz\/v1\/subscriptions\/\d+$/,
      reply: ({ path }) => {
        const found = subscriptions.find((s) => s.id === path.split("/").pop());
        return found || { status: 404, body: { message: "Assinatura não encontrada" } };
      },
    },
    {
      method: "POST",
      path: "/myeduzz/v1/subscriptions/bulk-cancel",
      reply: () => ({
        status: 202,
        body: { message: "Cancelamento solicitado com sucesso. Aguarde o processo ser finalizado." },
      }),
    },
    {
      method: "PUT",
      path: /^\/myeduzz\/v1\/subscriptions\/\d+\/send-card-change-email$/,
      reply: () => ({ status: 202, body: {} }),
    },
    { path: "/myeduzz/v1/products", reply: () => page(products) },
    {
      path: /^\/myeduzz\/v1\/products\/\d+\/offers$/,
      reply: () => [
        {
          id: "12345",
          isDefault: true,
          name: "Oferta Base",
          checkoutUrl: "https://chk.eduzz.com/6uiwvmo4",
          defaultPrice: { currency: "BRL", value: 497 },
          prices: [{ currency: "BRL", value: 497 }],
        },
      ],
    },
  ];
}

module.exports = { ANA, BRUNO, COURSE, CLUB, sale, subscription, INVOICES, PRODUCTS, eduzzRoutes, daysAgo };
