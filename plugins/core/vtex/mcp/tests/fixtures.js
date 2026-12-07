/**
 * VTEX response fixtures, shaped after the examples in the official OpenAPI
 * specs (github.com/vtex/openapi-schemas). Fake people and numbers only.
 */

const ORDER_ID = "1268540501456-01";
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString();

function order(overrides = {}) {
  return {
    orderId: ORDER_ID,
    sequence: "501456",
    marketplaceOrderId: "",
    status: "handling",
    creationDate: daysAgo(3),
    authorizedDate: daysAgo(3),
    invoicedDate: null,
    value: 15990,
    totals: [
      { id: "Items", name: "Total dos Itens", value: 14990 },
      { id: "Shipping", name: "Total do Frete", value: 1000 },
    ],
    items: [
      {
        id: "310118469",
        productId: "35",
        refId: "000806",
        name: "Tênis Corrida Azul 42",
        quantity: 1,
        price: 14990,
        sellingPrice: 14990,
      },
    ],
    clientProfileData: {
      email: "3a9f1c2b7d@ct.vtex.com.br",
      firstName: "Ana",
      lastName: "Souza",
      document: "12345678909",
      documentType: "cpf",
      phone: "+5511987654321",
      isCorporate: false,
      userProfileId: "user-123",
    },
    shippingData: {
      address: {
        addressType: "residential",
        receiverName: "Ana Souza",
        street: "Rua das Flores",
        number: "100",
        complement: "apto 12",
        neighborhood: "Centro",
        city: "São Paulo",
        state: "SP",
        postalCode: "01000-000",
        country: "BRA",
      },
      logisticsInfo: [
        {
          itemIndex: 0,
          selectedSla: "Normal",
          deliveryCompany: "Correios",
          shippingEstimate: "5bd",
          shippingEstimateDate: daysAgo(-4),
          selectedDeliveryChannel: "delivery",
        },
      ],
    },
    paymentData: {
      transactions: [
        {
          payments: [
            {
              paymentSystemName: "Pix",
              group: "instantPayment",
              value: 15990,
              installments: 1,
              lastDigits: null,
              url: null,
            },
          ],
        },
      ],
    },
    packageAttachment: { packages: [] },
    storePreferencesData: { currencyCode: "BRL" },
    ...overrides,
  };
}

function shippedPackage(overrides = {}) {
  return {
    type: "Output",
    invoiceNumber: "NFe-00123",
    invoiceValue: 15990,
    issuanceDate: daysAgo(2),
    invoiceUrl: "https://example.test/nfe/123.pdf",
    invoiceKey: "35190000000000000000550010000001231000001234",
    courier: "Correios",
    trackingNumber: "BR123456789BR",
    trackingUrl: "https://example.test/track/BR123456789BR",
    courierStatus: {
      status: "ok",
      finished: false,
      deliveredDate: null,
      data: [
        { lastChange: daysAgo(2), description: "Objeto postado", city: "São Paulo", state: "SP" },
        { lastChange: daysAgo(1), description: "Em trânsito", city: "Campinas", state: "SP" },
      ],
    },
    ...overrides,
  };
}

const PROFILE = {
  id: "cl-1",
  userId: "user-123",
  email: "ana@example.com",
  firstName: "Ana",
  lastName: "Souza",
  document: "12345678909",
  documentType: "cpf",
  phone: "+5511987654321",
  homePhone: null,
  isCorporate: false,
  corporateName: null,
  createdIn: "2025-01-10T12:00:00Z",
};

function orderList(items = [listItem()], total = items.length) {
  return {
    list: items,
    facets: [],
    paging: { total, pages: Math.ceil(total / 10) || 0, currentPage: 1, perPage: 10 },
    stats: {},
  };
}

function listItem(overrides = {}) {
  return {
    orderId: ORDER_ID,
    sequence: "501456",
    creationDate: "2026-11-30T10:00:00+00:00",
    status: "invoiced",
    totalValue: 15990,
    currencyCode: "BRL",
    paymentNames: "Pix",
    totalItems: 1,
    ShippingEstimatedDate: "2026-12-08T10:00:00+00:00",
    ...overrides,
  };
}

module.exports = { ORDER_ID, order, shippedPackage, PROFILE, orderList, listItem, daysAgo };
