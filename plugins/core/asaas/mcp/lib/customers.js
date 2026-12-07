/**
 * Find the Asaas customer a conversation is about, and gate access to it.
 *
 * Who may see a customer's charges and subscriptions (see @hay/plugin-sdk/identity):
 *  - staff, or the customer Hay.chat core verified for the conversation when
 *    their email/phone matches the Asaas customer (a verified customer sees
 *    only their own record, whatever they type);
 *  - nobody verified (only asaas_create_charge, which core holds for approval,
 *    gets here: the customerData reads never run for them): a CPF/CNPJ (the
 *    lookup key) AND an email or phone that matches the Asaas customer. An
 *    email on its own is not enough: it is both the lookup key and the proof,
 *    so anyone who knows it would pass.
 *
 * @see https://docs.asaas.com/reference/list-customers  (filters: cpfCnpj, email)
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  ownsRecord,
  matchIdentity,
  hasIdentity,
} = require("@hay/plugin-sdk/identity");
const { asaasApi } = require("./client");
const { customerContacts, normalizeDocument } = require("./payments");

const MAX_CUSTOMERS = 3;

async function getCustomer(customerId) {
  return asaasApi("GET", `/v3/customers/${encodeURIComponent(customerId)}`);
}

/** True when this caller may see this customer (rules above). */
function mayAccess(identity, customer, { document, email, phone }) {
  const contacts = customerContacts(customer);
  if (identity.trust !== "none") return ownsRecord(identity, contacts);
  return Boolean(document) && matchIdentity(contacts, { email, phone }) !== null;
}

/**
 * The Asaas customers matching what the shopper gave, that this caller may see.
 * Throws BAD_INPUT when there is nothing to look up by, PRECONDITION when the
 * identity check fails (never echoing anything from the record).
 *
 * @param {{ cpf_cnpj?: string, email?: string, phone?: string }} args
 * @param {object} extra - the MCP handler's `extra` (carries core's verified customer).
 * @returns {Promise<{ customers: object[], found: boolean }>}
 */
async function resolveCustomers(args, extra) {
  const identity = callerIdentity(extra);
  const email = typeof args.email === "string" ? args.email.trim() : "";
  const phone = typeof args.phone === "string" ? args.phone.trim() : "";
  let document = null;
  if (args.cpf_cnpj) {
    document = normalizeDocument(args.cpf_cnpj);
    if (!document) {
      throw toolError(
        "BAD_INPUT",
        "That is not a valid CPF (11 digits) or CNPJ (14 digits). Ask the customer to check it.",
      );
    }
  }
  const searchEmail = email || (identity.trust === "verified" ? identity.email : null);
  if (!document && !searchEmail) {
    throw toolError(
      "BAD_INPUT",
      "Ask the customer for the CPF or CNPJ on their Asaas billing, plus the email or phone they " +
        "registered with.",
    );
  }
  if (identity.trust !== "staff" && identity.trust !== "verified") {
    if (!document) {
      throw toolError(
        "PRECONDITION",
        "Ask the customer for their CPF or CNPJ as well; an email alone cannot open their billing.",
        { details: { reason: "IDENTITY_REQUIRED" } },
      );
    }
    if (!hasIdentity({ email, phone })) {
      throw toolError(
        "PRECONDITION",
        "Ask the customer for the email or phone registered with this business too; billing is " +
          "only shared once it matches.",
        { details: { reason: "IDENTITY_REQUIRED" } },
      );
    }
  }

  const res = await asaasApi("GET", "/v3/customers", {
    query: document ? { cpfCnpj: document, limit: 10 } : { email: searchEmail, limit: 10 },
  });
  const all = (res?.data || []).filter((c) => !c.deleted);
  if (!all.length) return { customers: [], found: false };

  const allowed = all.filter((c) => mayAccess(identity, c, { document, email, phone }));
  if (!allowed.length) {
    throw toolError(
      "PRECONDITION",
      "The details given do not match the customer registered in Asaas. Do not share or hint at " +
        "any billing details; ask the customer to confirm the email or phone they registered " +
        "with, or hand off to the team.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
  return { customers: allowed.slice(0, MAX_CUSTOMERS), found: true };
}

/**
 * Gate for one record (a charge or a subscription) through its customer: staff,
 * the verified customer, or a matching email/phone the shopper gave.
 * Mirrors the payment_provider contract's resend rule. With `ownRecordOnly`
 * (customerData reads) a typed email/phone never counts: only staff or the
 * verified customer who is the record's customer.
 */
async function assertCustomerOfRecord(customerId, extra, { email, phone } = {}, options = {}) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return { matchedBy: "staff" };
  if (options.ownRecordOnly && identity.trust !== "verified") {
    throw toolError(
      "PRECONDITION",
      "The customer in this conversation is not verified, so their billing cannot be opened here.",
      { details: { reason: "IDENTITY_REQUIRED" } },
    );
  }
  if (!customerId) {
    throw toolError(
      "PRECONDITION",
      "Asaas has no customer on this record, so its details cannot be shared from here. Hand off.",
      { details: { reason: "NO_PAYER_IDENTITY" } },
    );
  }
  const customer = await getCustomer(customerId);
  const contacts = customerContacts(customer);
  if (ownsRecord(identity, contacts)) return { matchedBy: "verified" };
  if (options.ownRecordOnly) {
    throw toolError(
      "PRECONDITION",
      "This record belongs to someone other than the verified customer in this conversation. " +
        "Do not share any billing details.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
  if (!hasIdentity({ email, phone })) {
    throw toolError(
      "BAD_INPUT",
      "Ask the customer for the email or phone registered with this business first; billing " +
        "details are only shared after it matches.",
    );
  }
  if (!contacts.emails.length && !contacts.phones.length) {
    throw toolError(
      "PRECONDITION",
      "Asaas has no email or phone for this customer, so the details cannot be shared from here. " +
        "Hand off to the team.",
      { details: { reason: "NO_PAYER_IDENTITY" } },
    );
  }
  const matchedBy = matchIdentity(contacts, { email, phone });
  if (!matchedBy) {
    throw toolError(
      "PRECONDITION",
      "The email/phone given does not match the customer on this charge. Do not share any " +
        "billing details; ask the customer to confirm the email or phone they registered with.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
  return { matchedBy };
}

/**
 * True only for staff or the customer core verified for this conversation when
 * they are the Asaas customer on the record. An email or phone typed in the
 * chat does not count: used before handing out a link that steers money.
 */
async function isVerifiedCustomerOfRecord(customerId, extra) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return true;
  if (identity.trust !== "verified" || !customerId) return false;
  return ownsRecord(identity, customerContacts(await getCustomer(customerId)));
}

module.exports = {
  resolveCustomers,
  assertCustomerOfRecord,
  isVerifiedCustomerOfRecord,
  getCustomer,
};
