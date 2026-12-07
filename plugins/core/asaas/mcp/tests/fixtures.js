/** Asaas API fixtures shaped like the documented responses (fake data only). */

const DAY = 24 * 60 * 60 * 1000;
const date = (ms) => new Date(ms).toISOString().slice(0, 10);
/** Asaas date-time: Brasília wall clock, no offset. */
const brDateTime = (ms) =>
  new Date(ms - 3 * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");

function customer(overrides = {}) {
  return {
    object: "customer",
    id: "cus_000005219613",
    dateCreated: "2026-01-10",
    name: "Ana Souza",
    email: "Ana@Example.com",
    phone: null,
    mobilePhone: "11987654321",
    cpfCnpj: "24971563792",
    personType: "FISICA",
    deleted: false,
    additionalEmails: "financeiro@example.com",
    address: "Rua Um",
    ...overrides,
  };
}

function payment(overrides = {}) {
  return {
    object: "payment",
    id: "pay_080225913252",
    dateCreated: date(Date.now() - 5 * DAY),
    customer: "cus_000005219613",
    subscription: null,
    value: 150,
    netValue: 148.01,
    description: "Mensalidade dezembro",
    billingType: "PIX",
    status: "PENDING",
    dueDate: date(Date.now() + 2 * DAY),
    paymentDate: null,
    clientPaymentDate: null,
    invoiceUrl: "https://www.asaas.com/i/080225913252",
    invoiceNumber: "00005101",
    externalReference: "ORDER-123",
    deleted: false,
    bankSlipUrl: null,
    canBePaidAfterDueDate: true,
    refunds: null,
    ...overrides,
  };
}

const paidPix = (overrides = {}) =>
  payment({
    id: "pay_111",
    status: "RECEIVED",
    paymentDate: date(Date.now() - DAY),
    clientPaymentDate: date(Date.now() - DAY),
    ...overrides,
  });

const paidCard = (overrides = {}) =>
  payment({
    id: "pay_222",
    billingType: "CREDIT_CARD",
    status: "CONFIRMED",
    value: 100,
    paymentDate: date(Date.now() - DAY),
    ...overrides,
  });

const paidBoleto = (overrides = {}) =>
  payment({
    id: "pay_333",
    billingType: "BOLETO",
    status: "RECEIVED",
    value: 200,
    bankSlipUrl: "https://www.asaas.com/b/pdf/333",
    paymentDate: date(Date.now() - DAY),
    ...overrides,
  });

function subscription(overrides = {}) {
  return {
    object: "subscription",
    id: "sub_VXJBYgP2u0eO",
    dateCreated: "2026-01-10",
    customer: "cus_000005219613",
    billingType: "BOLETO",
    cycle: "MONTHLY",
    value: 150,
    nextDueDate: date(Date.now() + 10 * DAY),
    endDate: null,
    description: "Plano Mensal",
    status: "ACTIVE",
    deleted: false,
    ...overrides,
  };
}

const list = (data, hasMore = false) => ({
  object: "list",
  hasMore,
  totalCount: data.length,
  limit: 10,
  offset: 0,
  data,
});

const PIX_PAYLOAD =
  "00020101021226820014br.gov.bcb.pix2560qrpix-h.bradesco.com.br/9d36b84f-c70b-478f-b95c-12729b90ca2552040000530398654041.005802BR";

module.exports = {
  DAY,
  date,
  brDateTime,
  customer,
  payment,
  paidPix,
  paidCard,
  paidBoleto,
  subscription,
  list,
  PIX_PAYLOAD,
};
