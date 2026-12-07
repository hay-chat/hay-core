/**
 * Order tools: the "where is my order / what happened to my order" playbook.
 *
 *   bling_find_customer_orders  GET /contatos (+ /contatos/{id}) → GET /pedidos/vendas?idContato=
 *   bling_get_order             GET /pedidos/vendas?numero= | ?numerosLojas[]= → /pedidos/vendas/{id}
 *                               + /contatos/{id} (ownership) + /nfe/{id} + names
 *   bling_track_order           the order + GET /logisticas/objetos/{volume id}
 *   bling_add_order_note        PATCH /pedidos/vendas/{id} { observacoesInternas } (appends)
 *
 * No store-wide order browsing on purpose: a customer-facing agent only sees the
 * orders of the customer it is talking to.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  ownsRecord,
  lookupFor,
  NOT_VERIFIED,
  SHOPPER_EMAIL_HINT,
  SHOPPER_PHONE_HINT,
} = require("@hay/plugin-sdk/identity");
const { stalestShipment } = require("@hay/plugin-sdk/stale-tracking");
const { blingApi } = require("../lib/client");
const { handle, compact } = require("../lib/format");
const {
  findContacts,
  contactIdentity,
  ordersForContacts,
  resolveOrderFor,
  statusName,
} = require("../lib/lookups");
const { summarizeOrder, shapeOrder, volumes, trackVolume } = require("../lib/orders");

const MAX_ORDERS = 10;
const MAX_NOTE_LENGTH = 1000;

/** What the shopper typed to show the order is theirs; the tool matches it against the order. */
const SHOPPER_IDENTITY = {
  email: z.string().optional().describe(SHOPPER_EMAIL_HINT),
  phone: z.string().optional().describe(SHOPPER_PHONE_HINT),
  document: z
    .string()
    .optional()
    .describe(
      "Optional CPF or CNPJ the customer gave, with or without punctuation. Checked in addition " +
        "to the email or phone, never instead.",
    ),
};

const ORDER_REF = {
  ...SHOPPER_IDENTITY,
  order: z
    .string()
    .optional()
    .describe(
      "The order number the customer has: the store or marketplace order number (e.g. " +
        "2000012345678901 from Mercado Livre, #1042 from the online store) or the Bling order " +
        "number.",
    ),
  order_id: z
    .union([z.string(), z.number()])
    .optional()
    .describe("Bling's internal order id (order_id from bling_find_customer_orders). Use instead of order."),
};

/**
 * Contacts the caller may search: staff any, a verified customer only their own
 * (by their verified email/phone, or by a CPF/CNPJ whose contact is theirs).
 */
async function contactsFor(identity, { email, phone, document }) {
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  if (identity.trust === "staff") {
    if (!email && !phone && !document) {
      throw toolError("BAD_INPUT", "Give the customer's email, phone or CPF/CNPJ.");
    }
    if (document) return findContacts({ document });
    return email ? findContacts({ email }) : findContacts({ phone });
  }
  if (document) {
    const contacts = await findContacts({ document });
    return contacts.filter((c) => ownsRecord(identity, contactIdentity(c)));
  }
  const own = lookupFor(identity, { email, phone });
  let contacts = own.email ? await findContacts({ email: own.email }) : [];
  if (!contacts.length && own.phone) contacts = await findContacts({ phone: own.phone });
  return contacts;
}

function registerOrderTools(server) {
  server.tool(
    "bling_find_customer_orders",
    "Find a customer's orders in Bling, most recent first (up to 10), by their email, phone or " +
      "CPF/CNPJ. Each order has its Bling number, the store/marketplace order number, date, total, " +
      "status and the sales channel it came from (online store, Mercado Livre, Shopee…). Works " +
      "only for the verified customer of the conversation and returns only their orders. Use " +
      "bling_get_order with an order_id for details.",
    {
      email: z.string().optional().describe("Customer email, e.g. ana@example.com."),
      phone: z.string().optional().describe("Customer phone with area code, e.g. (11) 98765-4321."),
      document: z.string().optional().describe("Customer CPF or CNPJ, e.g. 123.456.789-09."),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const contacts = await contactsFor(identity, args);
      if (!contacts.length) {
        throw toolError(
          "NOT_FOUND",
          "No Bling customer matches that. Ask for the email, phone or CPF/CNPJ used on the " +
            "purchase, or for the order number and use bling_get_order.",
        );
      }
      const orders = await ordersForContacts(contacts);
      if (!orders.length) {
        throw toolError(
          "NOT_FOUND",
          "The customer is in Bling but has no sales orders there. If they bought recently the " +
            "order may not have been imported yet; ask for the order number and try bling_get_order.",
        );
      }
      const shown = [];
      for (const order of orders.slice(0, MAX_ORDERS)) shown.push(await summarizeOrder(order));
      const more = orders.length - shown.length;
      const latest = shown[0];
      return compact({
        orders: shown,
        more: more > 0 ? `${more} older orders not shown.` : null,
        summary:
          `Found ${orders.length} order${orders.length === 1 ? "" : "s"}` +
          (more > 0 ? ` (showing the ${shown.length} most recent)` : "") +
          `. Most recent: order ${latest.number}` +
          (latest.storeOrderNumber ? ` (store order ${latest.storeOrderNumber})` : "") +
          ` from ${latest.channel}, ${latest.date || "no date"}, status ${latest.status}.`,
      });
    }),
  );

  server.tool(
    "bling_get_order",
    "Get one order from Bling by the number the customer has (store or marketplace order number, " +
      "or the Bling number) or by order_id: status, sales channel (store/marketplace), items, " +
      "totals, installments, carrier, delivery address, tracking codes, and the invoice (NF-e) " +
      "number, state and DANFE link. The customer must be verified, or give the email or phone on " +
      "the order; it is checked before anything is returned.",
    ORDER_REF,
    handle(async (args, extra) => {
      const { order, contact } = await resolveOrderFor(args, callerIdentity(extra));
      return shapeOrder(order, contact);
    }),
  );

  server.tool(
    "bling_track_order",
    "Track an order's shipment (where is my order): per package, the carrier service, tracking " +
      "code, tracking status (posted, in transit, delivered, awaiting pickup, delayed…), the " +
      "carrier's latest description, tracking link and dates, and tracking.isStale when a shipped " +
      "parcel has gone too long without delivery. Same order reference and ownership check as " +
      "bling_get_order.",
    ORDER_REF,
    handle(async (args, extra) => {
      const { order } = await resolveOrderFor(args, callerIdentity(extra));
      const status = await statusName(order.situacao?.id);
      const packages = volumes(order);
      if (!packages.length) {
        return {
          order_id: order.id,
          number: order.numero,
          status,
          shipments: [],
          summary:
            `Order ${order.numero} (status: ${status || "unknown"}) has no shipment in Bling yet: ` +
            "nothing has been dispatched or no tracking was recorded.",
        };
      }
      const shipments = [];
      for (const volume of packages) shipments.push(await trackVolume(volume, order));
      const stalest = stalestShipment(shipments.map((s) => s.tracking));
      return compact({
        order_id: order.id,
        number: order.numero,
        status,
        shipments,
        isStale: stalest ? stalest.isStale : null,
        summary:
          `Order ${order.numero}: ` +
          shipments
            .map(
              (s) =>
                `${s.service || "shipment"} ${s.trackingCode || "(no code yet)"}: ${s.stageDescription}` +
                (s.trackingUrl ? ` Track: ${s.trackingUrl}` : ""),
            )
            .join(" | "),
        next: stalest?.isStale
          ? "The parcel looks stuck: apologise, share the tracking link and offer to hand off to the store team."
          : null,
      });
    }),
  );

  server.tool(
    "bling_add_order_note",
    "Add an internal note to an order in Bling (WRITE), e.g. what the customer reported or asked " +
      "for, so the store team sees it. Goes to the order's internal observations; earlier notes " +
      "are kept and the customer does not see it. Same order reference and ownership check as " +
      "bling_get_order.",
    {
      ...ORDER_REF,
      note: z.string().describe("The note, in plain words, e.g. 'Customer reports the box arrived damaged.'"),
    },
    handle(async (args, extra) => {
      const text = String(args.note || "").trim();
      if (!text) throw toolError("BAD_INPUT", "The note is empty; write what should be recorded.");
      if (text.length > MAX_NOTE_LENGTH) {
        throw toolError("BAD_INPUT", `Keep the note under ${MAX_NOTE_LENGTH} characters.`);
      }
      const { order } = await resolveOrderFor(args, callerIdentity(extra));
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      const entry = `[Hay.chat ${stamp} UTC] ${text}`;
      const existing = String(order.observacoesInternas || "").trimEnd();
      await blingApi("PATCH", `/pedidos/vendas/${order.id}`, {
        body: { observacoesInternas: existing ? `${existing}\n${entry}` : entry },
      });
      return {
        order_id: order.id,
        number: order.numero,
        note: entry,
        summary: `Added an internal note to order ${order.numero}. The store team will see it in Bling.`,
      };
    }),
  );
}

module.exports = { registerOrderTools };
