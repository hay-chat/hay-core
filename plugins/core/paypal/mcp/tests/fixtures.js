/**
 * PayPal API payloads shaped after the official OpenAPI examples
 * (paypal-rest-api-specifications: payments_payment_v2, checkout_orders_v2,
 * customer_disputes_v1, invoicing_v2, transaction_search). No real account data.
 */

const CAPTURE_ID = "2GG279541U471931P";
const ORDER_ID = "5O190127TN364715T";
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function capture(overrides = {}) {
  return {
    id: CAPTURE_ID,
    status: "COMPLETED",
    amount: { currency_code: "USD", value: "100.00" },
    invoice_id: "WC-1042",
    final_capture: true,
    create_time: "2026-11-20T10:00:05Z",
    supplementary_data: { related_ids: { order_id: ORDER_ID } },
    links: [],
    ...overrides,
  };
}

function refund(overrides = {}) {
  return {
    id: "1JU08902781691411",
    status: "COMPLETED",
    amount: { currency_code: "USD", value: "20.00" },
    create_time: "2026-11-21T09:00:00Z",
    links: [
      { rel: "self", href: "https://api-m.paypal.com/v2/payments/refunds/1JU08902781691411" },
      { rel: "up", href: `https://api-m.paypal.com/v2/payments/captures/${CAPTURE_ID}` },
    ],
    ...overrides,
  };
}

function order({ refunds = [], captures, status = "COMPLETED", payer, source, links = [] } = {}) {
  return {
    id: ORDER_ID,
    status,
    intent: "CAPTURE",
    create_time: "2026-11-20T10:00:00Z",
    payer: payer === undefined ? { email_address: "Ana@Example.com", payer_id: "QYR5Z8XDVJNXQ" } : payer,
    payment_source: source || { paypal: { email_address: "ana@example.com" } },
    purchase_units: [
      {
        reference_id: "default",
        invoice_id: "WC-1042",
        amount: { currency_code: "USD", value: "100.00" },
        payments: {
          captures: captures === undefined ? [{ id: CAPTURE_ID, status: "COMPLETED" }] : captures,
          refunds,
        },
      },
    ],
    links,
  };
}

function txRow({ id = CAPTURE_ID, email = "ana@example.com", value = "100.00", invoice = "WC-1042", date } = {}) {
  return {
    transaction_info: {
      transaction_id: id,
      transaction_event_code: "T0006",
      transaction_initiation_date: date || iso(Date.now() - 2 * 24 * HOUR),
      transaction_amount: { currency_code: "USD", value },
      transaction_status: "S",
      invoice_id: invoice,
    },
    payer_info: { email_address: email },
  };
}

function dispute(overrides = {}) {
  return {
    dispute_id: "PP-D-27803",
    create_time: "2026-11-25T10:00:00Z",
    update_time: "2026-11-26T10:00:00Z",
    reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    status: "WAITING_FOR_SELLER_RESPONSE",
    dispute_amount: { currency_code: "USD", value: "100.00" },
    dispute_life_cycle_stage: "INQUIRY",
    seller_response_due_date: "2026-12-10T10:00:00Z",
    disputed_transactions: [{ seller_transaction_id: CAPTURE_ID, buyer: { name: "Ana" } }],
    ...overrides,
  };
}

function invoice(overrides = {}) {
  return {
    id: "INV2-Z56S-5LLA-Q52L-CPZ5",
    status: "SENT",
    detail: {
      invoice_number: "0042",
      currency_code: "USD",
      reference: "1042",
      payment_term: { term_type: "DUE_ON_RECEIPT" },
      metadata: { recipient_view_url: "https://www.paypal.com/invoice/p/#Z565SLLAQ52LCPZ5" },
    },
    primary_recipients: [{ billing_info: { email_address: "bia@example.com" } }],
    amount: { currency_code: "USD", value: "150.00" },
    due_amount: { currency_code: "USD", value: "150.00" },
    ...overrides,
  };
}

module.exports = { CAPTURE_ID, ORDER_ID, HOUR, capture, refund, order, txRow, dispute, invoice };
