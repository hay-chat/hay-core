/**
 * Loggi API bodies in the documented shapes (https://docs.api.loggi.com/reference).
 * Values are made up.
 */

const COMPANY_ID = 3214;
const CODE = "AM1007503594LG";

const TOKEN = { idToken: "id-token-1", expiresIn: "300" };
const ACTIVATE = { companyId: COMPANY_ID };

function status(code, highLevelStatus, description, updatedTime, extra = {}) {
  return { code, highLevelStatus, description, updatedTime, ...extra };
}

function makeHistoryEntry(code, label, updatedTime, location = { city: "São Paulo", state: "SP" }) {
  return { status: status(code, label, `${label}.`, updatedTime), location };
}

function makePackage(overrides = {}) {
  return {
    loggiKey: "KIF511LG3LGGA3U8G28B4200NA",
    trackingCode: CODE,
    barcode: "LG3LGGA3U8G28B4200NA",
    status: status(11, "Em rota", "O pacote está a caminho.", "2026-12-06T10:00:00Z"),
    promisedDate: "2026-12-08",
    location: { city: "Campinas", state: "SP" },
    trackingHistory: [
      makeHistoryEntry(14, "Coletado", "2026-12-04T09:00:00Z"),
      makeHistoryEntry(11, "Em rota", "2026-12-06T10:00:00Z", { city: "Campinas", state: "SP" }),
      makeHistoryEntry(17, "Chegou em uma base", "2026-12-05T08:00:00Z"),
    ],
    deliveryInformation: {
      receiverName: "Maria das Dores",
      receiverDocument: "123456789-01",
      locationDescription: "CONCIERGE",
      links: [{ rel: "digital_signature", href: "https://files.example/sig.png" }],
    },
    pickup_receipt: {
      driver_name: "Leonardo Caprio",
      license_plate: "ABC4E67",
      pickup_end_time: "2026-12-04T09:00:00Z",
      transport_type: 1,
    },
    requestTime: "2026-12-07T12:00:00Z",
    ...overrides,
  };
}

function money(units, nanos) {
  return { currencyCode: "BRL", units: String(units), nanos };
}

const QUOTE = {
  packagesQuotations: [
    {
      quotations: [
        {
          price: {
            totalAmount: money(12, 450000000),
            baseAmount: money(3, 590000000),
            taxesAndFees: { icms: { amount: money(2, 970000000), rateTax: "0.12" } },
          },
          sloInDays: 1,
          freightType: "FREIGHT_TYPE_EXPRESS",
          freightTypeLabel: "Loggi Expresso",
          pickupType: "PICKUP_TYPE_SPOT",
          externalServiceId: "",
        },
        {
          price: { totalAmount: money(7, 150000000), baseAmount: money(3, 590000000) },
          sloInDays: 3,
          freightType: "FREIGHT_TYPE_ECONOMIC",
          freightTypeLabel: "Loggi Econômico",
          pickupType: "PICKUP_TYPE_SPOT",
          externalServiceId: "",
        },
      ],
    },
  ],
};

const ORIGIN_ENV = {
  LOGGI_ORIGIN_CEP: "01418200",
  LOGGI_ORIGIN_STREET: "Alameda Santos, 2400",
  LOGGI_ORIGIN_CITY: "São Paulo",
  LOGGI_ORIGIN_STATE: "SP",
};

module.exports = {
  COMPANY_ID,
  CODE,
  TOKEN,
  ACTIVATE,
  QUOTE,
  ORIGIN_ENV,
  makePackage,
  makeHistoryEntry,
  status,
};
