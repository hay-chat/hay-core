/** Iugu API fixtures shaped like the documented responses (fake data only). */

const DAY = 24 * 60 * 60 * 1000;
const date = (ms) => new Date(ms).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString().replace("Z", "+00:00");

const INVOICE_ID = "EBB161AAB22849BFA047D5F1DF55AEE9";
const CUSTOMER_ID = "6A7BE09792BA40CFB13AA504367E5E12";
const SUBSCRIPTION_ID = "282BF13F9DBF4D3D8C5D344FEA370F78";
const NEW_INVOICE_ID = "D12486C8148F4660B578B490861492DF";

const PIX_TEXT =
  "00020101021226890014br.gov.bcb.pix2567qr.iugu.com/public/payload/v2/cobv/EBB161AAB22849BFA047D5F1DF55AEE95204000053039865802BR";

function customer(overrides = {}) {
  return {
    id: CUSTOMER_ID,
    email: "Ana@Example.com",
    name: "Ana Souza",
    notes: "VIP - internal note",
    created_at: "2026-01-10T12:04:38-03:00",
    cc_emails: "financeiro@example.com",
    cpf_cnpj: "24971563792",
    zip_code: "13056-344",
    phone: "987654321",
    phone_prefix: "11",
    custom_variables: [{ name: "crm_id", value: "secret-123" }],
    street: "Rua Um",
    ...overrides,
  };
}

function invoice(overrides = {}) {
  return {
    id: INVOICE_ID,
    due_date: date(Date.now() + 2 * DAY),
    currency: "BRL",
    email: "ana@example.com",
    status: "pending",
    total_cents: 15000,
    total_paid_cents: 0,
    paid_at: null,
    paid_cents: null,
    payable_with: "all",
    order_id: "ORDER-123",
    external_reference: null,
    payer_name: "Ana Souza",
    payer_email: null,
    payer_cpf_cnpj: "24971563792",
    payer_phone: "987654321",
    payer_phone_prefix: "11",
    payer_address_street: "Rua Um",
    subscription_id: null,
    payment_booklet_id: null,
    customer_id: CUSTOMER_ID,
    variables: [],
    custom_variables: [{ name: "note", value: "internal" }],
    logs: [{ id: "L1", description: "Email de Fatura enviado!", notes: "staff@business.com" }],
    secure_url: "https://checkout.iugu.com/invoices/ebb161aa-b228-49bf-a047-d5f1df55aee9-cb03",
    refunded_cents: 0,
    refunded_at_iso: null,
    created_at_iso: iso(Date.now() - 5 * DAY),
    payment_method: null,
    credit_card_brand: null,
    credit_card_last_4: null,
    bank_slip: {
      digitable_line: "40192025089200000000700002008647710390000000376",
      bank_slip_pdf_url: "https://boletos.iugu.com/v1/public/invoice/ebb161aa/bank_slip.pdf",
    },
    pix: {
      qrcode: "https://faturas.iugu.com/qr_code/ebb161aa-b228-49bf-a047-d5f1df55aee9-cb03",
      qrcode_text: PIX_TEXT,
      status: "qr_code_created",
      end_to_end_id: null,
      end_to_end_refund_id: null,
    },
    ...overrides,
  };
}

const paidPix = (overrides = {}) =>
  invoice({
    status: "paid",
    paid_cents: 15000,
    total_paid_cents: 15000,
    paid_at: iso(Date.now() - DAY),
    payment_method: "iugu_pix",
    pix: {
      qrcode: null,
      qrcode_text: null,
      status: "paid",
      end_to_end_id: "E123",
      end_to_end_refund_id: null,
    },
    ...overrides,
  });

const paidCard = (overrides = {}) =>
  invoice({
    status: "paid",
    total_cents: 10000,
    paid_cents: 10000,
    total_paid_cents: 10000,
    paid_at: iso(Date.now() - DAY),
    payment_method: "iugu_credit_card",
    credit_card_brand: "VISA",
    credit_card_last_4: "1111",
    ...overrides,
  });

const paidBoleto = (overrides = {}) =>
  invoice({
    status: "paid",
    paid_cents: 15000,
    total_paid_cents: 15000,
    paid_at: iso(Date.now() - DAY),
    payment_method: "iugu_bank_slip",
    ...overrides,
  });

function subscription(overrides = {}) {
  return {
    id: SUBSCRIPTION_ID,
    suspended: false,
    plan_identifier: "basicplan",
    plan_name: "Plano Básico",
    price_cents: 4990,
    currency: "BRL",
    customer_name: "Ana Souza",
    customer_email: "ana@example.com",
    cycled_at: "2026-11-10",
    payable_with: ["credit_card", "bank_slip", "pix"],
    max_cycles: 0,
    cycles_count: 3,
    recent_invoices: [
      {
        id: INVOICE_ID,
        due_date: "2026-12-10",
        status: "pending",
        total: "R$ 49,90",
        secure_url: "https://checkout.iugu.com/invoices/x",
      },
    ],
    logs: [{ id: "L1", description: "Fatura criada", notes: "internal" }],
    custom_variables: [],
    expires_at: "2026-12-10",
    created_at: "2026-08-10T12:03:57-03:00",
    customer_id: CUSTOMER_ID,
    active: true,
    in_trial: null,
    ...overrides,
  };
}

const list = (items) => ({ facets: {}, totalItems: items.length, items });

module.exports = {
  DAY,
  date,
  iso,
  INVOICE_ID,
  CUSTOMER_ID,
  SUBSCRIPTION_ID,
  NEW_INVOICE_ID,
  PIX_TEXT,
  customer,
  invoice,
  paidPix,
  paidCard,
  paidBoleto,
  subscription,
  list,
};
