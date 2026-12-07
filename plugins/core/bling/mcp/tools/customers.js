/**
 * Customer (contato) tools.
 *
 *   bling_get_customer             GET /contatos?… → GET /contatos/{id}
 *   bling_update_customer_contact  PATCH /contatos/{id} { telefone, celular, endereco.geral }
 *
 * Only the verified customer's own record (staff: any). The update changes the
 * phone numbers and main address on file; it does not touch email, name or
 * CPF/CNPJ (identity and invoice data), and does not change orders already
 * placed, which keep their own delivery address.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, digits, ownsRecord, lookupFor, NOT_VERIFIED } = require("@hay/plugin-sdk/identity");
const { blingApi } = require("../lib/client");
const { handle, compact, str } = require("../lib/format");
const { findContacts, contactIdentity, getContact } = require("../lib/lookups");

const CUSTOMER_LOOKUP = {
  email: z.string().optional().describe("Customer email, e.g. ana@example.com."),
  phone: z.string().optional().describe("Customer phone with area code, e.g. (11) 98765-4321."),
  document: z.string().optional().describe("Customer CPF or CNPJ, e.g. 123.456.789-09."),
};

const CONTACT_STATUS = { A: "active", E: "deleted", I: "inactive", S: "no_activity" };

function address(geral) {
  if (!geral) return null;
  const shaped = compact({
    street: str(geral.endereco),
    number: str(geral.numero),
    complement: str(geral.complemento),
    district: str(geral.bairro),
    city: str(geral.municipio),
    state: str(geral.uf),
    zip: str(geral.cep),
  });
  return Object.keys(shaped).length ? shaped : null;
}

function shapeContact(contact) {
  const document = digits(contact.numeroDocumento);
  return compact({
    customer_id: contact.id,
    name: str(contact.nome),
    tradeName: str(contact.fantasia),
    personType: { F: "individual", J: "company", E: "foreign" }[contact.tipo] || null,
    // Only the ending: enough to confirm with the customer, not to read the number out.
    documentEnding: document ? document.slice(-4) : null,
    email: str(contact.email),
    invoiceEmail: str(contact.emailNotaFiscal),
    phone: str(contact.telefone),
    mobile: str(contact.celular),
    address: address(contact.endereco?.geral),
    status: CONTACT_STATUS[contact.situacao] || null,
  });
}

/** The single contact the caller may read or change, or a ToolError saying what to ask. */
async function resolveOwnContact(identity, args) {
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);

  let contacts;
  if (args.customer_id !== undefined && args.customer_id !== null && String(args.customer_id).trim()) {
    const contact = await getContact(digits(args.customer_id));
    contacts = contact ? [contact] : [];
  } else if (identity.trust === "staff") {
    const { email, phone, document } = args;
    if (!email && !phone && !document) {
      throw toolError("BAD_INPUT", "Give the customer's email, phone or CPF/CNPJ.");
    }
    if (document) contacts = await findContacts({ document });
    else contacts = email ? await findContacts({ email }) : await findContacts({ phone });
  } else if (args.document) {
    contacts = await findContacts({ document: args.document });
  } else {
    const own = lookupFor(identity, { email: args.email, phone: args.phone });
    contacts = own.email ? await findContacts({ email: own.email }) : [];
    if (!contacts.length && own.phone) contacts = await findContacts({ phone: own.phone });
  }

  if (identity.trust !== "staff") {
    contacts = contacts.filter((c) => ownsRecord(identity, contactIdentity(c)));
  }
  if (!contacts.length) {
    throw toolError(
      "NOT_FOUND",
      "No Bling customer record matches this customer. Ask for the email, phone or CPF/CNPJ used " +
        "on their purchases.",
    );
  }
  if (contacts.length > 1) {
    throw toolError(
      "PRECONDITION",
      `${contacts.length} Bling customer records match. Confirm with the customer which one ` +
        "(by the address or the ending of the CPF/CNPJ), then call again with customer_id.",
      { details: { matches: contacts.map(shapeContact) } },
    );
  }
  return contacts[0];
}

const UF = /^[A-Z]{2}$/;

/** Validate and normalise the requested changes into Bling's PATCH body. */
function contactPatch(contact, { new_phone, new_mobile, new_address }) {
  const body = {};
  if (new_phone !== undefined) {
    if (digits(new_phone).length < 10) {
      throw toolError("BAD_INPUT", "The phone needs the area code (DDD), e.g. (11) 3333-4444.");
    }
    body.telefone = new_phone.trim();
  }
  if (new_mobile !== undefined) {
    if (digits(new_mobile).length < 10) {
      throw toolError("BAD_INPUT", "The mobile needs the area code (DDD), e.g. (11) 98765-4321.");
    }
    body.celular = new_mobile.trim();
  }
  if (new_address) {
    const zip = new_address.zip !== undefined ? digits(new_address.zip) : undefined;
    if (zip !== undefined && zip.length !== 8) throw toolError("BAD_INPUT", "The CEP must have 8 digits, e.g. 01310-100.");
    const uf = new_address.state !== undefined ? new_address.state.trim().toUpperCase() : undefined;
    if (uf !== undefined && !UF.test(uf)) throw toolError("BAD_INPUT", "The state must be its 2-letter code, e.g. SP.");
    const given = compact({
      endereco: str(new_address.street),
      numero: str(new_address.number),
      complemento: new_address.complement !== undefined ? new_address.complement.trim() : undefined,
      bairro: str(new_address.district),
      municipio: str(new_address.city),
      uf,
      cep: zip ? `${zip.slice(0, 5)}-${zip.slice(5)}` : undefined,
    });
    if (Object.keys(given).length) {
      // The whole main address is sent: a nested object in a PATCH may replace, not merge.
      body.endereco = { geral: { ...(contact.endereco?.geral || {}), ...given } };
    }
  }
  if (!Object.keys(body).length) {
    throw toolError("BAD_INPUT", "Nothing to change: give a new phone, mobile or address.");
  }
  return body;
}

function registerCustomerTools(server) {
  server.tool(
    "bling_get_customer",
    "Get the customer's record in Bling: name, email, invoice email, phone, mobile, main address " +
      "and the last 4 digits of their CPF/CNPJ. Find it by the customer's email, phone or CPF/CNPJ, " +
      "or by customer_id. Works only for the verified customer of the conversation.",
    {
      ...CUSTOMER_LOOKUP,
      customer_id: z.union([z.string(), z.number()]).optional().describe("Bling contact id, when known."),
    },
    handle(async (args, extra) => {
      const contact = await resolveOwnContact(callerIdentity(extra), args);
      const shaped = shapeContact(contact);
      return {
        customer: shaped,
        summary: `${shaped.name || "Customer"} (id ${shaped.customer_id}).`,
      };
    }),
  );

  server.tool(
    "bling_update_customer_contact",
    "Update the verified customer's phone, mobile or main address in Bling (WRITE). Does not " +
      "change email, name or CPF/CNPJ, and does not change the delivery address of orders already " +
      "placed: say so to the customer and add a note to the order if a pending delivery must change.",
    {
      ...CUSTOMER_LOOKUP,
      customer_id: z.union([z.string(), z.number()]).optional().describe("Bling contact id from bling_get_customer."),
      new_phone: z.string().optional().describe("New landline with area code, e.g. (11) 3333-4444."),
      new_mobile: z.string().optional().describe("New mobile with area code, e.g. (11) 98765-4321."),
      new_address: z
        .object({
          street: z.string().optional().describe("Street, e.g. Rua das Flores."),
          number: z.string().optional().describe("Number, e.g. 123."),
          complement: z.string().optional().describe("Complement, e.g. apto 42 (empty to clear)."),
          district: z.string().optional().describe("Bairro, e.g. Centro."),
          city: z.string().optional().describe("City, e.g. São Paulo."),
          state: z.string().optional().describe("State code, e.g. SP."),
          zip: z.string().optional().describe("CEP, e.g. 01310-100."),
        })
        .optional()
        .describe("Only the parts that change; the rest of the address is kept."),
    },
    handle(async (args, extra) => {
      const contact = await resolveOwnContact(callerIdentity(extra), args);
      const body = contactPatch(contact, args);
      await blingApi("PATCH", `/contatos/${contact.id}`, { body });
      const updated = shapeContact({
        ...contact,
        ...body,
        endereco: body.endereco ? { ...contact.endereco, ...body.endereco } : contact.endereco,
      });
      const changed = [
        body.telefone ? "phone" : null,
        body.celular ? "mobile" : null,
        body.endereco ? "address" : null,
      ].filter(Boolean);
      return {
        customer: updated,
        summary:
          `Updated the ${changed.join(", ")} on ${updated.name || "the customer"}'s Bling record. ` +
          "Orders already placed keep their delivery address.",
      };
    }),
  );
}

module.exports = { registerCustomerTools, shapeContact, contactPatch };
