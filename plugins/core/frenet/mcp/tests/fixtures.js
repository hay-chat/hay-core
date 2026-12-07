/**
 * Frenet API bodies in the documented shapes (field names and typos from
 * https://docs.frenet.com.br/reference). Values are made up.
 */

const SERVICES = {
  Message: "",
  ShippingSeviceAvailableArray: [
    { ServiceCode: "03220", ServiceDescription: "SEDEX", Carrier: "Correios", CarrierCode: "COR" },
    { ServiceCode: "03298", ServiceDescription: "PAC", Carrier: "Correios", CarrierCode: "COR" },
    {
      ServiceCode: "JAD_EXP",
      ServiceDescription: ".Package",
      Carrier: "Jadlog",
      CarrierCode: "JAD",
    },
    {
      ServiceCode: "LOG_EXP",
      ServiceDescription: "Loggi Express",
      Carrier: "Loggi",
      CarrierCode: "LOG",
    },
  ],
};

function makeEvent(overrides = {}) {
  return {
    EventDateTime: "2026-12-01T10:00:00",
    EventLocation: "CURITIBA/PR",
    EventDescription: "Objeto em trânsito - por favor aguarde",
    EventType: "RO",
    ...overrides,
  };
}

function makeTracking(code, events, overrides = {}) {
  return {
    TrackingNumber: code,
    TrackingUrl: `https://rastreamento.example/${code}`,
    ServiceDescrition: "SEDEX",
    ErrorMessage: "",
    TrackingEvents: events,
    ...overrides,
  };
}

function makeQuoteService(overrides = {}) {
  return {
    Carrier: "Correios",
    CarrierCode: "COR",
    ServiceCode: "03298",
    ServiceDescription: "PAC",
    ShippingPrice: "23.45",
    DeliveryTime: "7",
    OriginalShippingPrice: "30.00",
    OriginalDeliveryTime: "5",
    Error: false,
    Msg: "",
    ...overrides,
  };
}

const QUOTE = {
  ShippingSevicesArray: [
    makeQuoteService(),
    makeQuoteService({
      ServiceCode: "03220",
      ServiceDescription: "SEDEX",
      ShippingPrice: "41.90",
      DeliveryTime: "2",
    }),
    makeQuoteService({
      Carrier: "Jadlog",
      CarrierCode: "JAD",
      ServiceCode: "JAD_EXP",
      ServiceDescription: ".Package",
      ShippingPrice: "0",
      DeliveryTime: "",
      Error: true,
      Msg: "CEP de destino não atendido",
    }),
  ],
  Timeout: 0,
};

const CEP = {
  CEP: "01310100",
  City: "São Paulo",
  District: "Bela Vista",
  Street: "Avenida Paulista",
  UF: "SP",
  Message: "",
};

module.exports = { SERVICES, QUOTE, CEP, makeEvent, makeTracking, makeQuoteService };
