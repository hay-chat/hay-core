/**
 * Tray-shaped fixtures (field names and string-typed values as in
 * https://developers.tray.com.br/#dados-completo-do-pedido-get) and route
 * tables for the fetch stub. Paths include the store's /web_api root.
 */

const { resetSession } = require("../lib/client");

const API = "https://loja.test/web_api";
const P = "/web_api";

function useEnv(overrides = {}) {
  process.env.TRAY_API_ADDRESS = API;
  process.env.TRAY_ACCESS_TOKEN = "token-1";
  process.env.TRAY_ACCESS_EXPIRES_AT = "2999-01-01T00:00:00Z";
  process.env.TRAY_REFRESH_TOKEN = "refresh-1";
  Object.assign(process.env, overrides);
  resetSession();
}

function makeCustomer(overrides = {}) {
  return {
    id: "21",
    name: "Danilo Ribeiro",
    cpf: "00474780040",
    cnpj: "",
    email: "danilo@example.com",
    phone: "1433334444",
    cellphone: "18999898989",
    city: "Araçatuba",
    state: "SP",
    registration_date: "2024-03-08",
    last_purchase: "2025-02-06",
    CustomerAddresses: [
      {
        CustomerAddress: {
          id: "167",
          address: "Rua Cristiano Olsen",
          number: "1067",
          complement: "apto 44",
          neighborhood: "Jardim Sumaré",
          city: "Araçatuba",
          state: "SP",
          zip_code: "16015-244",
          recipient: "Danilo R",
          type_delivery: "1",
        },
      },
    ],
    ...overrides,
  };
}

function makeOrder(overrides = {}) {
  const { Customer, OrderStatus, ...rest } = overrides;
  return {
    id: "1167",
    status: "A ENVIAR",
    date: "2025-02-06",
    hour: "09:46:09",
    customer_id: "21",
    partial_total: "900.00",
    taxes: "0",
    discount: "0",
    shipment: "PAC",
    shipment_value: "15.39",
    shipment_date: "",
    delivered: "",
    store_note: "",
    customer_note: "",
    discount_coupon: "",
    installment: "1",
    sending_code: "",
    sending_date: "0000-00-00",
    delivery_time: "5",
    payment_method: "Pix",
    payment_method_type: "pix",
    total: "915.39",
    payment_date: "0000-00-00",
    has_payment: "0",
    shipment_integrator: "Correios",
    estimated_delivery_date: "2025-02-13",
    tracking_url: "",
    delivery_date: "",
    urls: { payment: "https://loja.test/loja/pagamento.php?pedido=ABC" },
    OrderStatus: { id: "1", type: "open", status: "A ENVIAR", ...OrderStatus },
    Customer: makeCustomer(Customer),
    ProductsSold: [
      {
        ProductsSold: {
          product_id: "351",
          variant_id: "0",
          name: "tenis azul (Ref. ref351)",
          original_name: "tenis azul",
          quantity: "1",
          price: "900.00",
          reference: "ref351",
          text_variant: "",
        },
      },
    ],
    Payment: [],
    ...rest,
  };
}

/** GET complete order + PUT routes that record what was written. */
function orderRoutes(order, { writes = [] } = {}) {
  return [
    {
      method: "GET",
      path: `${P}/orders/${order.id}/complete`,
      reply: () => ({ Order: order }),
    },
    {
      method: "PUT",
      path: `${P}/orders/cancel/${order.id}`,
      reply: (ctx) => {
        writes.push({ kind: "cancel", ctx });
        return { message: "Saved", id: order.id, code: 200 };
      },
    },
    {
      method: "PUT",
      path: `${P}/orders/${order.id}`,
      reply: (ctx) => {
        writes.push({ kind: "update", body: ctx.body });
        return { message: "Saved", id: order.id, code: 200 };
      },
    },
  ];
}

module.exports = { API, P, useEnv, makeCustomer, makeOrder, orderRoutes };
