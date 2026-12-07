/**
 * Intelipost payloads shaped like the examples in the TMS Embarcador OpenAPI
 * document (docs.intelipost.com.br, reference/openapi.json). Fictional data.
 */

const event = (state, localized, iso, extra = {}) => ({
  shipment_order_volume_id: 335480590,
  shipment_order_volume_state: state,
  tracking_state: null,
  created_iso: iso,
  provider_message: null,
  provider_state: null,
  extra: [],
  shipment_volume_micro_state: {
    id: 69,
    code: "9",
    default_name: localized.toUpperCase(),
    i18n_name: state,
    description: `Micro status ${localized}.`,
    shipment_volume_state: state,
    shipment_volume_state_localized: localized,
    name: localized.toUpperCase(),
  },
  location: {
    address: "Rua Secreta",
    number: "182",
    city: null,
    state_code: null,
    zip_code: "04012-080",
  },
  shipment_order_volume_state_localized: localized,
  event_date_iso: iso,
  ...extra,
});

function volume(overrides = {}) {
  return {
    shipment_order_volume_number: "1",
    shipment_order_volume_state: "IN_TRANSIT",
    shipment_order_volume_state_localized: "Em trânsito",
    logistic_provider_tracking_code: "PZ562304306BR",
    tracking_code: "PZ562304306BR",
    weight: 12,
    shipment_order_volume_invoice: { invoice_key: "01234567890123455789012345678901234567891234" },
    delivered: false,
    delivered_late: false,
    estimated_delivery_date_iso: "2030-09-12T21:30:08.242-03:00",
    shipped_date_iso: "2030-09-09T11:01:00.000-03:00",
    delivered_date: null,
    shipment_order_volume_state_history_array: [
      event("SHIPPED", "Despachado", "2030-09-09T11:01:00.000-03:00"),
      event("IN_TRANSIT", "Em trânsito", "2030-09-10T08:00:00.000-03:00", {
        provider_message: "Objeto em trânsito - por favor aguarde",
        location: { address: "Rua X", city: "Cajamar", state_code: "SP" },
      }),
      event("NEW", "Criado", "2030-09-09T10:00:00.000-03:00"),
    ],
    ...overrides,
  };
}

function order(overrides = {}) {
  return {
    id: 275817237,
    order_number: "156151",
    sales_order_number: "PEDIDO-VENDA-001",
    created_iso: "2030-09-09T11:00:00.000-03:00",
    delivery_method_id: 1,
    delivery_method_name: "Correios PAC",
    logistic_provider_name: "Correios",
    estimated_delivery_date_iso: "2030-09-12T21:30:08.242-03:00",
    shipped_date_iso: "2030-09-09T11:01:00.000-03:00",
    tracking_url: "http://status.ondeestameupedido.com/tracking/ff6c6c14",
    warehouse_address_id: 5944,
    origin_street: "Rua Bela Cintra",
    origin_customer_email: "warehouse@store.example",
    additional_information: { key: "internal note" },
    end_customer: {
      first_name: "Maria",
      last_name: "Silva",
      email: "maria@example.com",
      phone: "1112345678",
      cellphone: "11987654321",
      federal_tax_payer_id: "97586646112",
      shipping_address: "Rua Dr Amancio de Carvalho",
      shipping_number: "182",
      shipping_quarter: "Vila Mariana",
      shipping_city: "São Paulo",
      shipping_zip_code: "04012-080",
      shipping_state_code: "SP",
    },
    shipment_order_volume_array: [volume()],
    ...overrides,
  };
}

function quoteContent(options) {
  return {
    origin_zip_code: "4012080",
    destination_zip_code: "4304011",
    id: 824070034271765500,
    client_id: 3606,
    delivery_options: options || [
      {
        delivery_method_id: 2,
        delivery_estimate_business_days: 4,
        provider_shipping_cost: 30.0,
        final_shipping_cost: 40.5,
        description: "Expresso",
        delivery_method_type: "EXPRESS",
        delivery_method_name: "Correios Sedex",
        logistic_provider_name: "Correios",
        delivery_estimate_date_exact_iso: "2030-12-01",
        scheduling_enabled: false,
        shown_to_client: true,
      },
      {
        delivery_method_id: 1,
        delivery_estimate_business_days: 9,
        provider_shipping_cost: 20.0,
        final_shipping_cost: 34.7,
        description: "Econômico",
        delivery_method_type: "STANDARD",
        delivery_method_name: "Correios PAC",
        logistic_provider_name: "Correios",
        delivery_estimate_date_exact_iso: "2030-12-08",
        shown_to_client: true,
      },
      {
        delivery_method_id: 7,
        delivery_estimate_business_days: 2,
        final_shipping_cost: 5,
        description: "Hidden",
        logistic_provider_name: "Loggi",
        shown_to_client: false,
      },
    ],
  };
}

module.exports = { order, volume, event, quoteContent };
