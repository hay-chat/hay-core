/**
 * Customer lookup (beyond the payment_provider contract).
 *
 *   pagarme_find_customer   GET /customers?email= | ?document=, GET /customers/{id},
 *                           GET /charges?customer_id=
 *
 * customerData tool (see ../tool-risk.js): a verified customer may only look
 * up their own email; a CPF/CNPJ is not part of a verified identity, so a hit
 * found by document is returned only when its email or phone matches the
 * verified customer (staff see any). Pagar.me often creates a new customer
 * record per order, so every exact match (up to 5) is returned with their
 * charges merged.
 * @see https://docs.pagar.me/reference/listar-clientes-1
 * @see https://docs.pagar.me/reference/obter-cliente-1
 * @see https://docs.pagar.me/reference/listar-cobranças
 */

const { z } = require("zod");
const { toolError, toolErrorResult } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  sameEmail,
  digits,
  NOT_VERIFIED,
} = require("@hay/plugin-sdk/identity");
const { pagarmeApi } = require("../lib/client");
const { normalizePayment, contactOf } = require("../lib/payments");

const MAX_CUSTOMERS = 5;
const MAX_CHARGES = 10;

const ok = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

function summarizeCustomer(c) {
  const { phones } = contactOf(c);
  return {
    id: c.id,
    name: c.name || null,
    email: c.email || null,
    phone: phones[0] || null,
    type: c.type || null,
    code: c.code || null,
    createdAt: c.created_at || null,
  };
}

function registerCustomerTools(server) {
  server.registerTool(
    "pagarme_find_customer",
    {
      description:
        "Find the customer in Pagar.me by email or by CPF/CNPJ, with their most recent charges " +
        "(status, method, amount, refunds; never a Pix code) so the next step needs no extra " +
        "lookup. found=false when Pagar.me has no customer with that email or document.",
      inputSchema: {
        email: z.string().optional().describe("Email the customer paid with."),
        document: z
          .string()
          .optional()
          .describe("Customer's CPF or CNPJ (digits, with or without punctuation)."),
      },
    },
    async ({ email, document }, extra) => {
      try {
        const identity = callerIdentity(extra);
        if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
        const askedEmail = email?.trim() || undefined;
        const doc = digits(document);
        if (document && doc.length !== 11 && doc.length !== 14) {
          throw toolError(
            "BAD_INPUT",
            `"${document}" is not a CPF (11 digits) or CNPJ (14 digits).`,
          );
        }
        // Only the verified customer's own email (staff: any); by document the
        // hits are checked against the verified customer below.
        const byEmail = !doc ? lookupFor(identity, { email: askedEmail }).email : null;
        if (!byEmail && !doc) {
          throw toolError(
            "BAD_INPUT",
            "Provide the email the customer paid with, or their CPF/CNPJ.",
          );
        }

        const list = await pagarmeApi("GET", "/customers", {
          query: byEmail ? { email: byEmail, size: 20 } : { document: doc, size: 20 },
        });
        const exact = (list?.data || [])
          .filter((c) => (byEmail ? sameEmail(c.email, byEmail) : digits(c.document) === doc))
          .slice(0, MAX_CUSTOMERS);
        // The list does not always carry phones: read each full record.
        const customers = [];
        for (const hit of exact) {
          customers.push(await pagarmeApi("GET", `/customers/${encodeURIComponent(hit.id)}`));
        }
        const visible = customers.filter((c) => ownsRecord(identity, contactOf(c)));
        if (!visible.length) {
          // Same answer whether nothing matched or the match belongs to someone else.
          return ok({
            found: false,
            message:
              "Pagar.me has no customer for that " +
              (byEmail ? "email" : "document") +
              " that matches this conversation's customer. Ask for the email used to pay, or " +
              "look the order up in the store.",
          });
        }

        const charges = new Map();
        for (const c of visible) {
          const res = await pagarmeApi("GET", "/charges", {
            query: { customer_id: c.id, size: MAX_CHARGES },
          });
          for (const ch of res?.data || []) charges.set(String(ch.id), ch);
        }
        const payments = [...charges.values()]
          .map(normalizePayment)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .slice(0, MAX_CHARGES);
        return ok({ found: true, customers: visible.map(summarizeCustomer), payments });
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );
}

module.exports = { registerCustomerTools };
