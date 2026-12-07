/**
 * Conta Azul customers (pessoas): resolving what a customer says (a CPF/CNPJ, an
 * email, a phone) to their record, and checking that a record belongs to the
 * customer asking.
 *
 * Endpoints (OpenAPI "Pessoas", https://developers.contaazul.com/open-api-docs/open-api-person):
 *   GET /v1/pessoas        ?documentos= | ?emails= | ?telefones= | ?busca= (document or name)
 *                          → { items: [{ id, nome, documento, email, telefone, ativo, perfis }], totalItems }
 *   GET /v1/pessoas/{id}   full record: email (comma-separated), telefone_celular,
 *                          telefone_comercial, contato_cobranca_faturamento { emails, whatsapp },
 *                          enderecos, perfis, tipo_pessoa, documento
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  digits,
  sameEmail,
  samePhone,
  ownsRecord,
  lookupFor,
  assertRecordAccess,
  NOT_VERIFIED,
} = require("@hay/plugin-sdk/identity");
const { caGet, caGetOrNull } = require("./client");
const { str } = require("./format");

const MAX_CANDIDATES = 5;

async function getPerson(id) {
  const value = String(id ?? "").trim();
  if (!value) return null;
  return (await caGetOrNull(`/v1/pessoas/${encodeURIComponent(value)}`)) || null;
}

/** Emails and phones on a person, for identity checks (own and billing contact, not other contacts). */
function personIdentity(person) {
  if (!person) return { emails: [], phones: [] };
  const emails = String(person.email || "")
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter(Boolean);
  const billing = person.contato_cobranca_faturamento || {};
  for (const e of Array.isArray(billing.emails) ? billing.emails : []) {
    if (typeof e === "string" && e.trim()) emails.push(e.trim());
  }
  const phones = [person.telefone_celular, person.telefone_comercial, billing.whatsapp].filter(
    (p) => typeof p === "string" && p.trim(),
  );
  return { emails, phones };
}

/** True when a CPF/CNPJ the customer typed is the one on the record. */
function sameDocument(given, onRecord) {
  const a = digits(given);
  return a.length >= 11 && a === digits(onRecord);
}

const listItems = (body) => (Array.isArray(body?.items) ? body.items : []);

/**
 * People matching a CPF/CNPJ, an email or a phone, read in full. Every candidate
 * is checked against what was asked before it counts: the list filters are
 * documented only as "documentos", "emails", "telefones", not how they match.
 *
 * @param {{ document?: string|null, email?: string|null, phone?: string|null }} by
 */
async function findPeople({ document, email, phone }) {
  let attempts;
  let matches;
  if (document) {
    const doc = digits(document);
    if (doc.length !== 11 && doc.length !== 14) {
      throw toolError("BAD_INPUT", "A CPF has 11 digits and a CNPJ 14. Ask the customer to check the number.");
    }
    // TODO(verify): whether `documentos` wants digits or the formatted number; `busca` covers both.
    attempts = [{ documentos: doc }, { busca: doc }];
    matches = (p) => sameDocument(doc, p.documento);
  } else if (email) {
    attempts = [{ emails: email.trim() }];
    matches = (p) => personIdentity(p).emails.some((e) => sameEmail(e, email));
  } else if (phone) {
    // TODO(verify): the phone format `telefones` matches; national digits are sent.
    const d = digits(phone);
    attempts = [{ telefones: d.length >= 12 && d.startsWith("55") ? d.slice(2) : d }];
    matches = (p) => personIdentity(p).phones.some((ph) => samePhone(ph, phone));
  } else {
    throw toolError("BAD_INPUT", "Give the customer's CPF/CNPJ, email or phone to look them up.");
  }

  for (const filter of attempts) {
    const list = listItems(await caGet("/v1/pessoas", { ...filter, pagina: 1, tamanho_pagina: 10 }));
    const people = [];
    for (const candidate of list.slice(0, MAX_CANDIDATES)) {
      const person = await getPerson(candidate.id);
      if (person && matches(person)) people.push(person);
    }
    if (people.length) return people;
  }
  return [];
}

/** A person shaped for the agent: no full CPF/CNPJ, no internal fields. */
function shapePerson(person) {
  const document = digits(person.documento);
  const { emails, phones } = personIdentity(person);
  const address = (Array.isArray(person.enderecos) ? person.enderecos : [])[0];
  const out = {
    customer_id: person.id,
    name: str(person.nome),
    personType: { Física: "individual", Jurídica: "company", Estrangeira: "foreign" }[person.tipo_pessoa] || str(person.tipo_pessoa),
    // Only the ending: enough to confirm with the customer, not to read the number out.
    documentEnding: document ? document.slice(-4) : null,
    emails: [...new Set(emails)],
    phones: [...new Set(phones)],
    city: str(address?.cidade),
    state: str(address?.estado),
    active: typeof person.ativo === "boolean" ? person.ativo : null,
  };
  return Object.fromEntries(
    Object.entries(out).filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && !v.length)),
  );
}

/**
 * The single customer record the caller may read: staff look anyone up; a
 * verified customer only their own (by the CPF/CNPJ they give, or by the email
 * and phone core verified). Throws a ToolError saying what to ask otherwise.
 *
 * @param {ReturnType<import("@hay/plugin-sdk/identity").callerIdentity>} identity
 * @param {{ customer_id?: string, document?: string, email?: string, phone?: string }} args
 */
async function resolveOwnCustomer(identity, args) {
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);

  let people;
  if (str(args.customer_id)) {
    const person = await getPerson(args.customer_id);
    people = person ? [person] : [];
  } else if (args.document) {
    people = await findPeople({ document: args.document });
  } else if (identity.trust === "staff") {
    if (!args.email && !args.phone) {
      throw toolError("BAD_INPUT", "Give the customer's CPF/CNPJ, email or phone.");
    }
    people = args.email ? await findPeople({ email: args.email }) : await findPeople({ phone: args.phone });
  } else {
    const own = lookupFor(identity, { email: args.email, phone: args.phone });
    people = own.email ? await findPeople({ email: own.email }) : [];
    if (!people.length && own.phone) people = await findPeople({ phone: own.phone });
  }

  // A verified customer only gets a record carrying their verified email or phone.
  if (identity.trust !== "staff") people = people.filter((p) => ownsRecord(identity, personIdentity(p)));

  if (!people.length) {
    throw toolError(
      "NOT_FOUND",
      "No Conta Azul customer record matches this customer. Ask for the CPF/CNPJ, email or phone " +
        "the business has on file for them.",
    );
  }
  if (people.length > 1) {
    throw toolError(
      "PRECONDITION",
      `${people.length} Conta Azul customer records match. Confirm with the customer which one ` +
        "(by the city or the ending of the CPF/CNPJ), then call again with customer_id.",
      { details: { matches: people.map(shapePerson) } },
    );
  }
  return people[0];
}

const DOCUMENT_MISMATCH =
  "The CPF/CNPJ given does not match this sale. Nothing about the sale can be shared; do not " +
  "reveal or hint at any detail on it. Ask the customer to confirm the CPF/CNPJ used on the " +
  "purchase, or hand off to the team.";

/**
 * Throw unless the caller may see a record (a sale) of this person: staff, the
 * verified customer whose email/phone is on it, or a shopper who typed the
 * email or phone on it. A CPF/CNPJ is printed on invoices and boletos, so it
 * never opens a sale on its own: when given it must also match, after the
 * email/phone did. The error never reveals the person's data.
 */
function assertPersonAccess(identity, person, args) {
  assertRecordAccess(identity, personIdentity(person), { email: args.email, phone: args.phone });
  if (identity.trust === "staff" || !args.document) return;
  if (!person || !sameDocument(args.document, person.documento)) {
    throw toolError("PRECONDITION", DOCUMENT_MISMATCH, { details: { reason: "IDENTITY_MISMATCH" } });
  }
}

/** True when assertPersonAccess lets this caller see the person's records. */
function mayAccessPerson(identity, person, args) {
  try {
    assertPersonAccess(identity, person, args);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  getPerson,
  personIdentity,
  sameDocument,
  findPeople,
  shapePerson,
  resolveOwnCustomer,
  assertPersonAccess,
  mayAccessPerson,
};
