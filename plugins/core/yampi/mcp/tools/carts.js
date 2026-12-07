/**
 * Abandoned-cart tool.
 *
 *   yampi_find_abandoned_carts   GET /checkout/carts?q=<email>&include=items,customer
 *
 * Docs: https://docs.yampi.com.br/api-reference/checkout/carrinhos-abandonados/listar-carrinhos-abandonados
 *       (`q` searches the customer's name, email or phone; hits are checked for an
 *        exact email match)
 *
 * The recovery link returned is the cart's `unauth_simulate_url`, which opens
 * the cart without signing anyone in. `simulate_url` and the customer's
 * `login_url` / `token` sign the holder in as the customer, so they are never
 * returned.
 */

const { z } = require("zod");
const { yampiList, rel } = require("../lib/client");
const { callerIdentity, verifiedEmail } = require("@hay/plugin-sdk/identity");
const {
  ok,
  fail,
  toolError,
  money,
  num,
  when,
  sortKey,
  sameEmail,
  READ,
} = require("../lib/format");

function cartEmail(cart) {
  return rel(cart.customer)?.email || cart.tracking_data?.email || null;
}

function summarizeCart(cart) {
  const totals = cart.totalizers || {};
  return {
    id: cart.id,
    createdAt: when(cart.created_at),
    updatedAt: when(cart.updated_at),
    items: rel(cart.items, []).map((item) => {
      const sku = rel(item.sku) || {};
      return {
        name: sku.title || null,
        sku: sku.sku || null,
        quantity: num(item.quantity),
        unitPrice: money(item.price),
      };
    }),
    totals: {
      subtotal: money(totals.subtotal),
      discount: money(totals.discount),
      shipping: money(totals.shipment),
      total: money(totals.total),
    },
    lastPaymentStatus: cart.last_transaction_status || null,
    recoveryUrl: cart.unauth_simulate_url || null,
  };
}

function registerCartTools(server) {
  server.registerTool(
    "yampi_find_abandoned_carts",
    {
      description:
        "Find a customer's abandoned checkouts by email, newest first: items, totals, whether " +
        "a payment was refused, and a recoveryUrl that reopens the cart so the customer can " +
        "finish buying. Use it when a customer says checkout failed or asks to finish a purchase.",
      inputSchema: {
        email: z.string().optional().describe("Email the customer used at checkout."),
        limit: z.number().int().min(1).optional().describe("Carts to return (default 3, max 10)."),
      },
      annotations: READ,
    },
    async ({ email, limit }, extra) => {
      try {
        const lookup = verifiedEmail(callerIdentity(extra), email?.trim() || undefined);
        if (!lookup) throw toolError("BAD_INPUT", "Provide the customer's email.");
        const { items } = await yampiList(
          "/checkout/carts",
          { q: lookup, include: ["items", "customer"], limit: 30 },
          { fresh: true },
        );
        const carts = items
          .filter((cart) => sameEmail(cartEmail(cart), lookup))
          .sort((a, b) => sortKey(b.updated_at).localeCompare(sortKey(a.updated_at)))
          .slice(0, Math.min(limit ?? 3, 10));
        if (!carts.length) {
          return ok({ found: false, message: `No abandoned cart found for ${lookup}.` });
        }
        return ok({
          found: true,
          carts: carts.map(summarizeCart),
          next:
            "Send the recoveryUrl so the customer can finish the purchase. If a payment was " +
            "refused, suggest another method (Pix or boleto).",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerCartTools };
