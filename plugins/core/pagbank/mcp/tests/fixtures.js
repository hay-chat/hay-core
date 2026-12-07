/**
 * PagBank Orders API fixtures shaped like the documented responses (fake data
 * only): reference/criar-pedido-com-qr-code-pix-v2, criar-pagar-pedido-com-boleto,
 * consultar-pagamento, cancelar-pagamento, consultar-pedido-parametros.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const date = (ms) => iso(ms).slice(0, 10);

const PIX_CODE =
  "00020101021226850014br.gov.bcb.pix2563api-h.pagseguro.com/pix/v2/0F63EB5F-61B8-4466-A4C9-7F824193C2345204899953039865802BR";

const customer = {
  name: "Ana Souza",
  email: "Ana@Example.com",
  tax_id: "12345678909",
  phones: [{ type: "MOBILE", country: "55", area: "11", number: "987654321" }],
};

const link = (rel, href, media = "application/json", type = "GET") => ({ rel, href, media, type });

/** "v2" Pix: a WAITING PIX charge carrying the QR code. */
function pixCharge(overrides = {}) {
  return {
    id: "CHAR_114DB991-F5EA-496A-8D2C-4497F53CED22",
    reference_id: "1042",
    status: "WAITING",
    created_at: iso(Date.now() - HOUR),
    description: "Pedido 1042",
    amount: { value: 19990, currency: "BRL", summary: { total: 19990, paid: 0, refunded: 0 } },
    payment_response: { code: "20000", message: "SUCESSO" },
    payment_method: { type: "PIX", pix: { expiration_date: iso(Date.now() + HOUR) } },
    metadata: { ps_order_id: "ORDE_3D560F48-E086-4F3C-A5A1-B7AB7BEACC2C" },
    links: [
      link("SELF", "https://api.pagseguro.com/charges/CHAR_114DB991-F5EA-496A-8D2C-4497F53CED22"),
      link("QRCODE.PNG", "https://api.pagseguro.com/qrcode/QRCO_0F63EB5F/png", "image/png"),
      link("QRCODE.BASE64", "https://api.pagseguro.com/qrcode/QRCO_0F63EB5F/base64", "text/plain"),
    ],
    qr_code: { id: "QRCO_0F63EB5F-61B8-4466-A4C9-7F824193C234", text: PIX_CODE },
    ...overrides,
  };
}

function boletoCharge(overrides = {}) {
  return {
    id: "CHAR_60269EC9-9723-444D-AA49-C42813AF9613",
    reference_id: "1044",
    status: "WAITING",
    created_at: iso(Date.now() - HOUR),
    amount: { value: 34343, currency: "BRL", summary: { total: 34343, paid: 0, refunded: 0 } },
    payment_response: { code: "20000", message: "SUCESSO" },
    payment_method: {
      type: "BOLETO",
      boleto: {
        id: "6DD9494E-463C-4689-9436-AA3ADA873214",
        barcode: "08197081080010000001701152240436612400000034343",
        formatted_barcode: "08197.08108 00100.000017 01152.240436 6 12400000034343",
        due_date: date(Date.now() + 2 * DAY),
        holder: { name: "Joao Silva", tax_id: "07578643096", email: "joao@example.com" },
      },
    },
    links: [
      link("SELF", "https://boleto.pagseguro.com.br/6dd9494e.pdf", "application/pdf"),
      link("SELF", "https://boleto.pagseguro.com.br/6dd9494e.png", "image/png"),
      link("SELF", "https://api.pagseguro.com/charges/CHAR_60269EC9-9723-444D-AA49-C42813AF9613"),
    ],
    ...overrides,
  };
}

function cardCharge(overrides = {}) {
  return {
    id: "CHAR_D32A01A9-92A6-4755-B21D-7B6A1291F7AD",
    reference_id: "1043",
    status: "PAID",
    created_at: "2026-10-20T10:00:00.000-03:00",
    paid_at: "2026-10-20T10:00:05.000-03:00",
    amount: { value: 10000, currency: "BRL", summary: { total: 10000, paid: 10000, refunded: 0 } },
    payment_response: { code: "20000", message: "SUCESSO", reference: "1566411299393" },
    payment_method: {
      type: "CREDIT_CARD",
      installments: 2,
      capture: true,
      card: { brand: "VISA", first_digits: "411111", last_digits: "1111", holder: { name: "Bia" } },
    },
    links: [],
    metadata: {},
    ...overrides,
  };
}

function order(overrides = {}) {
  return {
    id: "ORDE_F87334AC-BB8B-42E2-AA85-8579F70AA328",
    reference_id: "1042",
    created_at: iso(Date.now() - HOUR),
    customer,
    items: [{ reference_id: "SKU-1", name: "Camiseta", quantity: 1, unit_amount: 19990 }],
    charges: [],
    links: [],
    ...overrides,
  };
}

/** "Classic" Pix order: QR codes, no charge until paid. */
function classicPixOrder(overrides = {}) {
  return order({
    id: "ORDE_AAAA1111-0000-0000-0000-000000000001",
    reference_id: "1050",
    qr_codes: [
      {
        id: "QRCO_86FE511B-E945-4FE1-BB5D-297974C0DB74",
        expiration_date: iso(Date.now() + HOUR),
        amount: { value: 5000 },
        text: PIX_CODE,
        links: [
          link("QRCODE.PNG", "https://api.pagseguro.com/qrcode/QRCO_86FE511B/png", "image/png"),
          link("QRCODE.BASE64", "https://api.pagseguro.com/qrcode/QRCO_86FE511B/base64", "text/plain"),
        ],
      },
    ],
    ...overrides,
  });
}

/** A PagBank error body. */
const pagbankError = (code, description, parameter_name) => ({
  error_messages: [{ code, description, ...(parameter_name ? { parameter_name } : {}) }],
});

module.exports = {
  HOUR,
  DAY,
  iso,
  date,
  PIX_CODE,
  customer,
  pixCharge,
  boletoCharge,
  cardCharge,
  order,
  classicPixOrder,
  pagbankError,
};
