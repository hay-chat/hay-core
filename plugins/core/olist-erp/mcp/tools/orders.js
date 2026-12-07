/**
 * Order tools — "where is my order", "what did I buy", "leave a note for the team".
 *
 *   olisterp_find_customer_orders  GET /contatos (by email/phone) → GET /pedidos (by CPF/CNPJ)
 *   olisterp_get_order             GET /pedidos?numero|numeroPedidoEcommerce → GET /pedidos/{id}
 *                                  (+ GET /notas/{id} for tracking, GET /notas/{id}/link)
 *   olisterp_add_order_note        GET /pedidos/{id} → PUT /pedidos/{id} (observacoesInternas)
 *                                  (+ POST /pedidos/{id}/marcadores)
 *
 * Changing an order's status, items or address, cancelling and invoicing are
 * left to the merchant on purpose: they post stock and accounts in the ERP.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  assertRecordAccess,
  NOT_VERIFIED,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { olistApi, olistGetOrNull } = require("../lib/client");
const { handle } = require("../lib/format");
const {
  MAX_ORDERS,
  cleanDocument,
  contactsOf,
  olistList,
  resolveOrder,
  orderAccess,
  orderUpdateBody,
  shapeOrderRow,
  shapeOrder,
  invoiceLinkOf,
  findContacts,
  ordersOfContacts,
  byNewest,
} = require("../lib/olist");

/** What the shopper typed to show the order is theirs; matched against the order by the tool. */
const SHOPPER_IDENTITY = {
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
};

const ORDER_REF = {
  reference: z
    .string()
    .optional()
    .describe(
      "What the customer calls the order: the ERP order number (e.g. 1042 or #1042) or the " +
        "store / marketplace order number (e.g. a Mercado Livre or Shopee order id).",
    ),
  order_id: z
    .string()
    .optional()
    .describe("Internal Olist ERP order id, from olisterp_find_customer_orders."),
  ...SHOPPER_IDENTITY,
};

/** The order, once the caller has shown it is theirs (or is staff). */
async function resolveOrderFor(args, extra) {
  const identity = callerIdentity(extra);
  const order = await resolveOrder(args, orderAccess(identity, args));
  assertRecordAccess(identity, contactsOf(order.cliente), args);
  return order;
}

/**
 * Invoice extras for an order: the invoice record when the order itself has no
 * tracking (carriers are often only set on the invoice), and the DANFE link once
 * the invoice is authorized.
 */
async function invoiceExtras(order) {
  const nf = order.notaFiscal && order.notaFiscal.id ? order.notaFiscal : null;
  const invoiceId = nf?.id || order.idNotaFiscal || null;
  if (!invoiceId) return { invoice: null, invoiceLink: null };
  const needInvoice = !order.transportador?.codigoRastreamento || !nf;
  const [invoice, invoiceLink] = await Promise.all([
    needInvoice ? olistGetOrNull(`/notas/${invoiceId}`) : null,
    invoiceLinkOf(invoiceId, nf?.situacao),
  ]);
  // The link waits for the authorized status, which only the invoice may carry.
  const link =
    invoiceLink ?? (!nf && invoice ? await invoiceLinkOf(invoiceId, invoice.situacao) : null);
  return { invoice, invoiceLink: link };
}

const NOTE_PREFIX = "[Hay.chat";

function appendNote(existing, line, now = new Date()) {
  const stamp = now.toISOString().slice(0, 16).replace("T", " ");
  const entry = `${NOTE_PREFIX} ${stamp} UTC] ${line.trim()}`;
  const before = typeof existing === "string" ? existing.trimEnd() : "";
  return before ? `${before}\n${entry}` : entry;
}

function registerOrderTools(server) {
  server.tool(
    "olisterp_find_customer_orders",
    "List a customer's orders in Olist ERP (Tiny), newest first, when they have no order " +
      "number. Searches by CPF/CNPJ, or by the customer's email or mobile phone (through their " +
      "ERP contact). Works only for the verified customer of the conversation and returns only " +
      "their orders: number, status, dates, total, channel, carrier and tracking. Call " +
      "olisterp_get_order with an order_id for items, invoice and payment.",
    {
      document: z
        .string()
        .optional()
        .describe("Customer's CPF or CNPJ, with or without punctuation (e.g. 123.456.789-09)."),
      email: z.string().optional().describe("Customer's email, when there is no CPF/CNPJ."),
      phone: z.string().optional().describe("Customer's mobile phone, when there is no email."),
    },
    handle(async ({ document, email, phone }, extra) => {
      const identity = callerIdentity(extra);
      if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);

      let orders;
      if (document && document.trim()) {
        orders = await olistList("/pedidos", {
          cpfCnpj: cleanDocument(document),
          orderBy: "desc",
          limit: 20,
        });
        orders.sort(byNewest);
      } else {
        const asked = lookupFor(identity, {
          email: email?.trim() || undefined,
          phone: phone?.trim() || undefined,
        });
        let contacts = asked.email ? await findContacts({ email: asked.email }) : [];
        if (!contacts.length && asked.phone) contacts = await findContacts({ phone: asked.phone });
        if (!contacts.length && !asked.email && !asked.phone) {
          throw toolError(
            "BAD_INPUT",
            "Ask the customer for the CPF/CNPJ or the email used on their orders.",
          );
        }
        orders = contacts.length ? await ordersOfContacts(contacts) : [];
      }

      // Customer data: staff see any customer's orders, a verified customer only
      // orders whose customer email or phone is theirs.
      const owned = orders.filter((o) => ownsRecord(identity, contactsOf(o.cliente)));
      if (!owned.length) {
        throw toolError(
          "NOT_FOUND",
          "No Olist ERP order was found for this customer. Ask for the order number from their " +
            "confirmation email and use olisterp_get_order, or confirm the CPF/CNPJ or email " +
            "used at checkout.",
        );
      }

      const rows = owned.slice(0, MAX_ORDERS).map(shapeOrderRow);
      const more = owned.length - rows.length;
      const latest = rows[0];
      return {
        orders: rows,
        summary:
          `Found ${owned.length} order${owned.length === 1 ? "" : "s"}` +
          (more > 0 ? ` (showing the ${rows.length} most recent)` : "") +
          `. Most recent: order ${latest.number ?? latest.order_id}, ${latest.status}` +
          (latest.createdAt ? `, placed ${latest.createdAt}` : "") +
          ".",
      };
    }),
  );

  server.tool(
    "olisterp_get_order",
    "Get one order from Olist ERP (Tiny) by its number, the store/marketplace order number or " +
      "its order_id: status and stage (open, approved, preparing_shipment, invoiced, " +
      "ready_to_ship, shipped, delivered, not_delivered, returning, cancelled), dates, items, " +
      "totals in BRL, payment method, carrier, tracking code and link, the invoice (nota " +
      "fiscal) number, status and DANFE link once authorized, and a supportSummary with " +
      "tracking.isStale when a shipped order has gone too long without delivery. Unless the " +
      "customer is verified, pass the email or phone they gave: it must match the order.",
    ORDER_REF,
    handle(async (args, extra) => {
      const order = await resolveOrderFor(args, extra);
      const { invoice, invoiceLink } = await invoiceExtras(order);
      return shapeOrder(order, { invoice, invoiceLink });
    }),
  );

  server.tool(
    "olisterp_add_order_note",
    "Add a line to an order's internal notes in Olist ERP (observações internas), stamped " +
      "with date and time, for the merchant's team. Earlier notes are kept and the customer " +
      "does not see it. Optionally also tag the order with a marker (e.g. 'troca', " +
      "'atendimento') so the team can filter it in the ERP. Use it to record what the " +
      "customer asked or what was promised.",
    {
      ...ORDER_REF,
      note: z.string().min(1).max(1000).describe("The note, in the merchant's language."),
      marker: z
        .string()
        .max(50)
        .optional()
        .describe("Optional marker (tag) to add to the order, e.g. 'atendimento'."),
    },
    handle(async (args, extra) => {
      if (!args.note.trim()) throw toolError("BAD_INPUT", "The note is empty.");
      const order = await resolveOrderFor(args, extra);
      const notes = appendNote(order.observacoesInternas, args.note);

      // PUT takes the whole AtualizarPedidoModelRequest: everything the order
      // has goes back (payment installments, nature of operation, dates, the
      // customer-facing note) so nothing is cleared. `order` is the full
      // GET /pedidos/{id}; resolveOrderFor fails before here if it cannot be read.
      await olistApi("PUT", `/pedidos/${order.id}`, {
        body: orderUpdateBody(order, { observacoesInternas: notes }),
      });

      const marker = args.marker?.trim();
      if (marker) {
        try {
          await olistApi("POST", `/pedidos/${order.id}/marcadores`, {
            body: [{ descricao: marker }],
          });
        } catch (err) {
          return {
            order_id: order.id,
            number: order.numeroPedido,
            noteSaved: true,
            markerSaved: false,
            summary:
              `Note saved on order ${order.numeroPedido}, but the marker "${marker}" could not be ` +
              `added (${err?.message || "error"}). Do not add the note again.`,
          };
        }
      }
      return {
        order_id: order.id,
        number: order.numeroPedido,
        noteSaved: true,
        ...(marker ? { markerSaved: true } : {}),
        summary:
          `Note saved on order ${order.numeroPedido}` +
          (marker ? ` and marked "${marker}"` : "") +
          ". The merchant's team will see it in Olist ERP.",
      };
    }),
  );
}

module.exports = { registerOrderTools, appendNote, resolveOrderFor };
