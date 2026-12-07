/**
 * Buyer-support tools over Eduzz sales.
 *
 *   eduzz_find_purchases  a buyer's purchases (verified buyer or staff only)
 *   eduzz_get_purchase    one sale: payment, payment link, refund state (identity-gated)
 *
 * Eduzz's public API has no refund endpoint, so refunds are explained here
 * (state, request date, reason) and handed off to the producer.
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-sales
 * @see https://developers.eduzz.com/reference/api/get-myeduzz-v1-sales-id
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  assertRecordAccess,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const {
  MAX_DAYS,
  DEFAULT_DAYS,
  saleIdentity,
  documentMatches,
  saleMatchesBuyer,
  searchSales,
  loadSale,
  shapeSale,
} = require("../lib/sales");
const { ok, fold, formatMoney, day } = require("../lib/format");

const MAX_LISTED = 10;

const TRANSACTION = z
  .string()
  .describe(
    'The Eduzz sale (invoice) number from the buyer\'s purchase email, e.g. "84512377", or ' +
      "the transaction from eduzz_find_purchases.",
  );
const CPF = z
  .string()
  .optional()
  .describe(
    "CPF or CNPJ the buyer gave you, with or without punctuation (e.g. 123.456.789-09). It " +
      "narrows a search or is checked in addition to the email/phone; it never proves identity.",
  );

const STATUS_FILTER = {
  paid: "paid",
  pago: "paid",
  refunded: "refunded",
  reembolsado: "refunded",
  open: "open",
  aberto: "open",
  pending: "waitingPayment",
  waiting: "waitingPayment",
  pendente: "waitingPayment",
  canceled: "canceled",
  cancelled: "canceled",
  cancelado: "canceled",
  expired: "expired",
  expirado: "expired",
};

function oneLine(s) {
  return `${s.product.name || "Product"} (${s.transaction}): ${s.statusLabel}, ${
    s.paymentMethodLabel || "unknown method"
  }, ${formatMoney(s.amount, s.currency)}, ${day(s.createdAt) || "unknown date"}`;
}

/**
 * Who a buyer lookup searches for. A verified buyer only ever searches their
 * own email (a different email is refused); staff search what they ask.
 */
function buyerKeys(extra, { email, cpf }) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") {
    if (!email && !cpf) throw toolError("BAD_INPUT", "Pass the buyer's email or CPF/CNPJ.");
    return { keys: { email, document: email ? undefined : cpf }, narrowByDocument: Boolean(email && cpf) };
  }
  const own = lookupFor(identity, { email });
  if (!own.email) {
    throw toolError(
      "PRECONDITION",
      "Eduzz finds purchases by email, and the verified buyer has no email on file. Ask for " +
        "the sale number from their purchase email and use eduzz_get_purchase.",
    );
  }
  // A verified buyer's CPF narrows their own sales; it never widens the search.
  return { keys: { email: own.email }, narrowByDocument: Boolean(cpf) };
}

/**
 * Throws unless this caller may see this sale: staff, the verified buyer whose
 * email/phone is on it, or a buyer who typed the email or phone on it. A
 * CPF/CNPJ is printed on invoices and boletos, so it never opens a sale on its
 * own: when given it must also match, after the email/phone did. The error
 * never reveals the buyer's data.
 */
function assertSaleAccess(identity, sale, { email, phone, cpf }) {
  assertRecordAccess(identity, saleIdentity(sale), { email, phone });
  if (identity.trust === "staff" || !cpf) return;
  if (!documentMatches(sale, cpf)) {
    throw toolError(
      "PRECONDITION",
      "The CPF/CNPJ given does not match this purchase. Nothing about it can be shared; do not " +
        "reveal or hint at any detail on it. Ask the buyer to confirm the CPF used at checkout, " +
        "or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
}

function refundNext(shaped) {
  const r = shaped.refund;
  if (r.state === "requested") {
    return (
      "The refund was requested and Eduzz is processing it. Do not say the money has arrived; " +
      "card refunds show on the statement when the issuer posts them."
    );
  }
  if (r.state === "refunded") {
    return "Already refunded. If the buyer has not received it, hand off to the team.";
  }
  if (r.state === "none") {
    return (
      "If the buyer wants a refund, Hay.chat cannot refund Eduzz sales: tell them their request " +
      `(paid ${r.daysSincePayment ?? "?"} days ago) goes to the team, and hand off.`
    );
  }
  return undefined;
}

function saleNext(shaped) {
  if (shaped.paymentLink) {
    return `Send the buyer the payment link (paymentLink) to pay by ${shaped.paymentMethodLabel}.`;
  }
  return refundNext(shaped);
}

function registerPurchaseTools(server) {
  server.registerTool(
    "eduzz_find_purchases",
    {
      description:
        "Find the buyer's Eduzz purchases (newest first): product, sale number, status, payment " +
        "method (Pix, boleto, card), amount, date and refund state. Searches the verified " +
        "buyer's own email; staff can search by email or CPF/CNPJ. Covers the last 365 days " +
        "unless you pass `days`.",
      inputSchema: {
        email: z.string().optional().describe("Buyer's email (staff, or the verified buyer's own)."),
        cpf: CPF,
        product: z
          .string()
          .optional()
          .describe('Only purchases of a product whose name contains this (e.g. "marketing digital").'),
        status: z
          .string()
          .optional()
          .describe('Only purchases in this status: "paid", "pending", "refunded", "canceled", "expired".'),
        days: z
          .number()
          .int()
          .min(1)
          .max(MAX_DAYS)
          .optional()
          .describe(`How many days back to search (default ${DEFAULT_DAYS}, at most ${MAX_DAYS}).`),
      },
    },
    async ({ email, cpf, product, status, days }, extra) => {
      try {
        const { keys, narrowByDocument } = buyerKeys(extra, { email, cpf });
        const statusFilter = status ? STATUS_FILTER[fold(status)] : undefined;
        const { sales, total, truncated, from, to } = await searchSales({
          email: keys.email,
          document: keys.document,
          status: statusFilter,
          days,
        });
        const productQuery = fold(product);
        const shaped = sales
          // The server filtered by buyer; check again so nothing else is ever returned.
          .filter((s) => saleMatchesBuyer(s, keys))
          .filter((s) => !narrowByDocument || documentMatches(s, cpf))
          .filter((s) => !productQuery || fold(s.product?.name).includes(productQuery))
          .map((s) => shapeSale(s));
        const listed = shaped.slice(0, MAX_LISTED);
        const searched = `between ${day(from)} and ${day(to)}`;
        return ok({
          found: shaped.length > 0,
          count: shaped.length,
          purchases: listed,
          more: shaped.length > MAX_LISTED ? shaped.length - MAX_LISTED : undefined,
          searchedFrom: day(from),
          searchedTo: day(to),
          truncated: truncated ? { totalOnEduzz: total } : undefined,
          summary: shaped.length
            ? `${shaped.length} purchase${shaped.length === 1 ? "" : "s"} ${searched}: ` +
              listed.map(oneLine).join("; ") +
              "."
            : `No Eduzz purchases for this buyer ${searched}.`,
          next: !shaped.length
            ? "Ask the buyer which email they used at checkout (it can differ from the one in this " +
              "chat), or search further back with a larger `days`."
            : truncated
              ? "The buyer has many purchases; only the newest were read. Narrow with `product` or `status`."
              : undefined,
        });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "eduzz_get_purchase",
    {
      description:
        "Open one Eduzz purchase by its sale number: status, payment method (Pix, boleto, card " +
        "brand and installments), amount, the payment link while unpaid, the subscription it " +
        "belongs to, and its refund state (requested, refunded, days since payment). Unless the " +
        "conversation is with the verified buyer, pass the email or phone the buyer gave you; it " +
        "must match the purchase (a CPF/CNPJ alone is not enough, it is only checked as well). Hay.chat cannot refund Eduzz sales: for a refund, " +
        "hand off to the team.",
      inputSchema: {
        transaction: TRANSACTION,
        email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
        phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
        cpf: CPF,
      },
    },
    async ({ transaction, email, phone, cpf }, extra) => {
      try {
        const sale = await loadSale(transaction);
        assertSaleAccess(callerIdentity(extra), sale, { email, phone, cpf });
        const shaped = shapeSale(sale);
        return ok({ ...shaped, summary: oneLine(shaped) + ".", next: saleNext(shaped) });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerPurchaseTools };
