/**
 * Contact tools — "what details do you have for me?", "update my email/phone/address".
 *
 *   olisterp_find_contact    GET /contatos (cpfCnpj | email | celular)
 *   olisterp_update_contact  GET /contatos (as above) → GET /contatos/{id} → PUT /contatos/{id}
 *
 * Only the verified customer's own contact is read or changed. Orders already
 * placed keep the delivery address they were placed with.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  lookupFor,
  ownsRecord,
  assertOwnsRecord,
  NOT_VERIFIED,
} = require("@hay/plugin-sdk/identity");
const { olistApi, olistGetOrNull } = require("../lib/client");
const { handle, compact } = require("../lib/format");
const { cleanDocument, maskDocument, contactsOf, findContacts, digits } = require("../lib/olist");

const FIND_SHAPE = {
  document: z.string().optional().describe("Customer's CPF or CNPJ, with or without punctuation."),
  email: z.string().optional().describe("Customer's email."),
  phone: z.string().optional().describe("Customer's mobile phone."),
};

/**
 * The verified customer's contacts (staff: whoever was asked for). A document
 * search is filtered by ownership like any other.
 */
async function ownContacts({ document, email, phone }, extra) {
  const identity = callerIdentity(extra);
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);

  let found;
  if (document && document.trim()) {
    found = await findContacts({ document: cleanDocument(document) });
  } else {
    const asked = lookupFor(identity, {
      email: email?.trim() || undefined,
      phone: phone?.trim() || undefined,
    });
    if (!asked.email && !asked.phone) {
      throw toolError("BAD_INPUT", "Give the customer's CPF/CNPJ, email or mobile phone.");
    }
    found = asked.email ? await findContacts({ email: asked.email }) : [];
    if (!found.length && asked.phone) found = await findContacts({ phone: asked.phone });
  }

  const owned = found.filter((c) => ownsRecord(identity, contactsOf(c)));
  if (!owned.length) {
    throw toolError(
      "NOT_FOUND",
      "No Olist ERP contact was found for this customer. Check the CPF/CNPJ or email they used " +
        "on their orders.",
    );
  }
  return { identity, contacts: owned };
}

function shapeContact(c) {
  const a = c.endereco || {};
  return compact({
    contact_id: c.id,
    name: c.nome,
    tradeName: c.fantasia,
    document: maskDocument(c.cpfCnpj),
    email: c.email,
    mobile: c.celular,
    phone: c.telefone,
    address: compact({
      street: a.endereco,
      number: a.numero,
      complement: a.complemento,
      neighborhood: a.bairro,
      city: a.municipio,
      state: a.uf,
      postalCode: a.cep,
    }),
  });
}

/** The address fields a customer can change, in ERP names. */
const ADDRESS_FIELDS = {
  street: "endereco",
  number: "numero",
  complement: "complemento",
  neighborhood: "bairro",
  city: "municipio",
  state: "uf",
  postal_code: "cep",
};

function isEmail(value) {
  return /^[^\s@()]+@[^\s@()]+\.[^\s@()]+$/.test(value);
}

function registerContactTools(server) {
  server.tool(
    "olisterp_find_contact",
    "Look up the customer's own registration (contact) in Olist ERP (Tiny) by CPF/CNPJ, email " +
      "or mobile phone: name, email, phones and address on file, CPF/CNPJ masked. Works only " +
      "for the verified customer of the conversation. Use it before " +
      "olisterp_update_contact, or when the customer asks which details the store has.",
    FIND_SHAPE,
    handle(async (args, extra) => {
      const { contacts } = await ownContacts(args, extra);
      const shaped = contacts.slice(0, 3).map(shapeContact);
      return {
        contacts: shaped,
        summary:
          shaped.length === 1
            ? `Found the customer's registration: ${shaped[0].name}` +
              (shaped[0].email ? `, ${shaped[0].email}` : "") +
              (shaped[0].address?.city ? `, ${shaped[0].address.city}` : "") +
              "."
            : `Found ${shaped.length} registrations for this customer; ask which one is current.`,
      };
    }),
  );

  server.tool(
    "olisterp_update_contact",
    "Update the customer's own registration in Olist ERP (Tiny): email, mobile phone, landline " +
      "and/or address. Finds the contact by CPF/CNPJ, email or phone like olisterp_find_contact " +
      "and changes only the fields given. Works only for the verified customer. Confirm the new " +
      "details with the customer first. It does not change orders already placed: their " +
      "delivery address stays as it was.",
    {
      ...FIND_SHAPE,
      contact_id: z
        .string()
        .optional()
        .describe("Contact id from olisterp_find_contact, when the customer has several."),
      new_email: z.string().optional().describe("New email."),
      new_mobile: z.string().optional().describe("New mobile phone, e.g. (11) 99999-0000."),
      new_phone: z.string().optional().describe("New landline."),
      street: z.string().optional().describe("New street (logradouro)."),
      number: z.string().optional().describe("New street number."),
      complement: z.string().optional().describe("New complement, e.g. 'apto 12'."),
      neighborhood: z.string().optional().describe("New neighbourhood (bairro)."),
      city: z.string().optional().describe("New city."),
      state: z.string().optional().describe("New state, two letters, e.g. SP."),
      postal_code: z.string().optional().describe("New CEP, e.g. 01310-100."),
    },
    handle(async (args, extra) => {
      const changes = {};
      if (args.new_email?.trim()) {
        const email = args.new_email.trim();
        if (!isEmail(email)) throw toolError("BAD_INPUT", `"${email}" is not a valid email.`);
        changes.email = email;
      }
      if (args.new_mobile?.trim()) {
        if (digits(args.new_mobile).length < 10) {
          throw toolError("BAD_INPUT", "The mobile number needs the area code (DDD).");
        }
        changes.celular = args.new_mobile.trim();
      }
      if (args.new_phone?.trim()) changes.telefone = args.new_phone.trim();

      const address = {};
      for (const [arg, field] of Object.entries(ADDRESS_FIELDS)) {
        if (typeof args[arg] === "string" && args[arg].trim()) address[field] = args[arg].trim();
      }
      if (address.cep && digits(address.cep).length !== 8) {
        throw toolError("BAD_INPUT", "The CEP should have 8 digits, e.g. 01310-100.");
      }
      if (address.uf) {
        if (!/^[A-Za-z]{2}$/.test(address.uf)) {
          throw toolError("BAD_INPUT", "The state should be its two letters, e.g. SP.");
        }
        address.uf = address.uf.toUpperCase();
      }
      if (!Object.keys(changes).length && !Object.keys(address).length) {
        throw toolError("BAD_INPUT", "Say what to change: email, mobile, phone or address.");
      }

      const { identity, contacts } = await ownContacts(args, extra);
      let target;
      if (args.contact_id?.trim()) {
        target = contacts.find((c) => String(c.id) === args.contact_id.trim());
        if (!target) {
          throw toolError(
            "PRECONDITION",
            "That contact is not one of this customer's registrations. Use olisterp_find_contact.",
          );
        }
      } else if (contacts.length > 1) {
        throw toolError(
          "BAD_INPUT",
          "This customer has several registrations. Ask which one to update, then call again " +
            "with contact_id.",
          { details: { matches: contacts.map(shapeContact) } },
        );
      } else {
        target = contacts[0];
      }

      // Re-read the full record and check ownership on it before writing.
      const current = await olistGetOrNull(`/contatos/${target.id}`);
      if (!current) throw toolError("NOT_FOUND", "The contact no longer exists in Olist ERP.");
      assertOwnsRecord(identity, contactsOf(current));

      // Name and person type always go back, and the address as a whole, so the
      // update is safe whether the PUT merges or replaces the record.
      // TODO(verify): whether PUT /contatos/{id} treats omitted fields as unchanged.
      const body = compact({
        nome: current.nome,
        tipoPessoa: current.tipoPessoa,
        ...changes,
        endereco: Object.keys(address).length ? { ...(current.endereco || {}), ...address } : null,
      });
      await olistApi("PUT", `/contatos/${current.id}`, { body });

      const changed = [
        ...Object.keys(changes).map(
          (k) => ({ email: "email", celular: "mobile", telefone: "phone" })[k],
        ),
        ...(Object.keys(address).length ? ["address"] : []),
      ];
      return {
        contact_id: current.id,
        updated: changed,
        contact: shapeContact({
          ...current,
          ...changes,
          endereco: body.endereco || current.endereco,
        }),
        summary:
          `Updated the customer's ${changed.join(", ")} in Olist ERP. Orders already placed keep ` +
          "their original delivery address; if one has not shipped, the store's team must change it.",
      };
    }),
  );
}

module.exports = { registerContactTools };
