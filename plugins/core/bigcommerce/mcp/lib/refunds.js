/**
 * Refund planning, shared by bigcommerce_calculate_refund (read) and
 * bigcommerce_create_refund (held write).
 *
 * BigCommerce payment actions (Orders V3):
 *   POST /v3/orders/{id}/payment_actions/refund_quotes   amounts + refund methods; changes nothing
 *   POST /v3/orders/{id}/payment_actions/refunds         schedules the refund at the gateway
 *
 * Docs: https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/order-operations/payment-actions/create-order-refund-quotes
 *       https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/order-operations/payment-actions/create-order-refund
 *       https://docs.bigcommerce.com/docs/store-operations/orders/refunds
 *
 * Items: PRODUCT (order product id + quantity), SHIPPING (order address id +
 * amount), ORDER (order id + amount, a tax-exempt custom amount). The quote's
 * `refund_methods` is a list of options, each a list of payments
 * `{ provider_id, amount, offline }`; the refund request repeats one option's
 * payments. An offline payment records a refund but moves no money, so only an
 * option whose payments are all online is used.
 */

const { bcApi, unwrap } = require("./client");
const { toolError, num, round2, money, clean } = require("./format");
const { paymentState, currencyOf } = require("./orders");

const norm = (s) =>
  String(s || "")
    .trim()
    .toLowerCase();

function resolveLine(products, req) {
  if (req.order_product_id !== undefined) {
    const line = products.find((p) => Number(p.id) === Number(req.order_product_id));
    if (line) return line;
  } else if (req.sku) {
    const lines = products.filter((p) => norm(p.sku) === norm(req.sku));
    if (lines.length === 1) return lines[0];
    if (lines.length > 1) {
      throw toolError(
        "BAD_INPUT",
        `SKU ${req.sku} is on several lines of this order. Pass order_product_id instead.`,
        { details: { lines: lines.map((p) => ({ orderProductId: p.id, name: p.name })) } },
      );
    }
  } else {
    throw toolError("BAD_INPUT", "Each item needs order_product_id or sku.");
  }
  throw toolError(
    "BAD_INPUT",
    `That item is not on this order. Items: ` +
      products.map((p) => `${p.id} (${p.sku || p.name})`).join(", "),
  );
}

/**
 * Validate a refund request against the order and ask BigCommerce for a quote.
 * @returns {Promise<{ items: object[], total: number, currency: string|null, method: object[]|null, quote: object }>}
 */
async function planRefund(order, { products, addresses }, args) {
  const ref = `#${order.id}`;
  const payment = paymentState(order);
  if (!payment.isPaid) {
    throw toolError(
      "PRECONDITION",
      `Order ${ref} has no captured payment (payment status "${payment.paymentStatus || "none"}"); ` +
        "there is nothing to refund.",
      { details: { reason: "NOT_PAID" } },
    );
  }
  if (payment.remaining <= 0) {
    throw toolError("PRECONDITION", `Order ${ref} is already fully refunded.`, {
      details: { reason: "FULLY_REFUNDED" },
    });
  }
  const reason = clean(args.reason) || undefined;

  const items = [];
  for (const req of args.items || []) {
    const line = resolveLine(products, req);
    const left = num(line.quantity) - num(line.quantity_refunded);
    if (req.quantity < 1 || req.quantity > left) {
      throw toolError(
        "BAD_INPUT",
        `Quantity ${req.quantity} for "${line.name}" must be between 1 and ${left} ` +
          "(units not yet refunded).",
      );
    }
    items.push({ item_type: "PRODUCT", item_id: line.id, quantity: req.quantity, reason });
  }
  if (args.refund_shipping) {
    const shipping = round2(order.shipping_cost_inc_tax);
    if (addresses.length !== 1 || shipping <= 0) {
      throw toolError(
        "PRECONDITION",
        addresses.length !== 1
          ? `Order ${ref} ships to ${addresses.length} addresses; the store team refunds its shipping.`
          : `Order ${ref} has no shipping charge to refund.`,
      );
    }
    items.push({ item_type: "SHIPPING", item_id: addresses[0].id, amount: shipping, reason });
  }
  if (args.amount !== undefined) {
    const amount = round2(args.amount);
    if (amount <= 0 || amount > payment.remaining) {
      throw toolError(
        "BAD_INPUT",
        `The amount must be above 0 and at most ${payment.remaining.toFixed(2)} ` +
          `${currencyOf(order) || ""} (what is left to refund on order ${ref}).`,
      );
    }
    items.push({ item_type: "ORDER", item_id: order.id, amount, reason });
  }
  if (!items.length) {
    throw toolError(
      "BAD_INPUT",
      "Say what to refund: items (sku or order_product_id + quantity), refund_shipping, and/or amount.",
    );
  }

  const quote =
    unwrap(
      await bcApi("POST", `/v3/orders/${order.id}/payment_actions/refund_quotes`, {
        body: { items },
        idempotent: true, // a quote changes nothing
      }),
    ) || {};
  const total = round2(quote.total_refund_amount);
  if (total > payment.remaining + 0.005) {
    throw toolError(
      "PRECONDITION",
      `BigCommerce quotes ${total.toFixed(2)}, more than the ${payment.remaining.toFixed(2)} left ` +
        `to refund on order ${ref}. Hand the refund to the store team.`,
    );
  }
  const options = Array.isArray(quote.refund_methods) ? quote.refund_methods : [];
  const method =
    options.find((o) => Array.isArray(o) && o.length > 0 && o.every((p) => p && !p.offline)) ||
    null;
  return { items, total, currency: currencyOf(order), method, quote, options };
}

/** What a plan looks like to the agent. */
function describePlan(order, plan) {
  return {
    orderNumber: order.id,
    refundAmount: money(plan.total, plan.currency),
    refundTax: money(plan.quote.total_refund_tax_amount, plan.currency),
    refundableByApi: plan.method !== null,
    refundTo: plan.method
      ? plan.method.map((p) => ({
          provider: p.provider_description || p.provider_id,
          amount: money(p.amount, plan.currency),
        }))
      : null,
    note: plan.method
      ? "Refunded items are not put back in stock, and the store may email the customer about the refund."
      : "BigCommerce offers no online refund for this payment (only offline or store credit). " +
        "The store team has to refund it outside Hay.chat.",
  };
}

module.exports = { planRefund, describePlan };
