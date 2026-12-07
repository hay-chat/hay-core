/**
 * Find the Iugu customer a conversation is about, and gate access to records.
 *
 * Who may do what (see @hay/plugin-sdk/identity):
 *  - list a customer's billing (iugu_find_customer, iugu_get_subscription):
 *    staff, or the customer Hay.chat core verified for the conversation, who
 *    sees only records whose email/phone matches theirs;
 *  - get the Pix code / boleto of one unpaid invoice (iugu_resend_payment):
 *    the above, or a shopper who gives the email or phone on that invoice
 *    (payment_provider contract rule 2);
 *  - change a record (second copy, refund, cancel a subscription): staff or the
 *    verified customer of record only. An email or phone typed in the chat is
 *    never enough for a write.
 *
 * Iugu's customer search (`query`) matches email, name, notes and custom
 * variables; it has no CPF/CNPJ filter, so a CPF/CNPJ only narrows the matches
 * found by email (and is not proof of identity).
 *
 * @see https://dev.iugu.com/reference/listar-cliente
 * @see https://dev.iugu.com/reference/buscar-cliente
 */

const { toolError } = require("@hay/plugin-sdk/tool-errors");
const {
  callerIdentity,
  ownsRecord,
  matchIdentity,
  hasIdentity,
  sameEmail,
  lookupFor,
} = require("@hay/plugin-sdk/identity");
const { iuguApi, IuguApiError } = require("./client");
const { customerContacts, invoiceContacts, normalizeDocument } = require("./invoices");

const MAX_CUSTOMERS = 3;

const NOT_VERIFIED =
  "The customer in this conversation is not verified, so their Iugu billing cannot be opened here.";
const NOT_THEIRS =
  "This record belongs to someone other than the verified customer in this conversation. Do not " +
  "share or hint at any billing details.";

async function getCustomer(customerId) {
  try {
    return await iuguApi("GET", `/v1/customers/${encodeURIComponent(customerId)}`);
  } catch (err) {
    // A removed customer leaves its invoices behind; judge those by their own contacts.
    if (err instanceof IuguApiError && err.code === "NOT_FOUND") return null;
    throw err;
  }
}

const digits = (value) => String(value ?? "").replace(/\D/g, "");

/**
 * The Iugu customers this caller may see, matching what was asked.
 *
 * @param {{ email?: string, phone?: string, cpf_cnpj?: string }} args
 * @param {object} extra - the MCP handler's `extra` (carries core's verified customer).
 * @returns {Promise<{ customers: object[], found: boolean, email: string }>}
 */
async function resolveCustomers(args, extra) {
  const identity = callerIdentity(extra);
  if (identity.trust === "none") {
    throw toolError("PRECONDITION", NOT_VERIFIED, { details: { reason: "IDENTITY_REQUIRED" } });
  }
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
  const asked = {
    email: typeof args.email === "string" ? args.email.trim() : undefined,
    phone: typeof args.phone === "string" ? args.phone.trim() : undefined,
  };
  const { email } = lookupFor(identity, asked);
  if (!email) {
    throw toolError(
      "BAD_INPUT",
      identity.trust === "staff"
        ? "Iugu finds customers by email. Pass the customer's email (a CPF/CNPJ only narrows the result)."
        : "The verified customer has no email on file, and Iugu finds customers by email. Hand off to the team.",
    );
  }

  const res = await iuguApi("GET", "/v1/customers", { query: { query: email, limit: 20 } });
  const matches = (res?.items || []).filter(
    (c) =>
      sameEmail(c.email, email) &&
      (!document || digits(c.cpf_cnpj) === document) &&
      (identity.trust === "staff" || ownsRecord(identity, customerContacts(c))),
  );
  return { customers: matches.slice(0, MAX_CUSTOMERS), found: matches.length > 0, email };
}

/** Every email/phone Iugu holds for a record: its own plus its customer's. */
async function contactsOf(record, own) {
  const contacts = { emails: [...own.emails], phones: [...own.phones] };
  if (record.customer_id) {
    const customer = await getCustomer(record.customer_id);
    if (customer) {
      const c = customerContacts(customer);
      contacts.emails.push(...c.emails);
      contacts.phones.push(...c.phones);
    }
  }
  return contacts;
}

const invoiceContactsOf = (invoice) => contactsOf(invoice, invoiceContacts(invoice));
const subscriptionContactsOf = (subscription) =>
  contactsOf(subscription, { emails: [subscription.customer_email].filter(Boolean), phones: [] });

/**
 * Gate for a write on an existing record, and for customer-data reads: staff, or
 * the verified customer whose email/phone is on it. Throws PRECONDITION otherwise, echoing nothing.
 * @returns {Promise<"staff" | "verified">}
 */
async function assertStaffOrOwner(contactsPromise, extra) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return "staff";
  if (identity.trust !== "verified") {
    throw toolError(
      "PRECONDITION",
      "Only the verified customer of this record (or the team) can make this change, and the " +
        "customer in this conversation is not verified. Do not make or promise the change; hand off.",
      { details: { reason: "IDENTITY_REQUIRED" } },
    );
  }
  if (!ownsRecord(identity, await contactsPromise())) {
    throw toolError("PRECONDITION", NOT_THEIRS, { details: { reason: "IDENTITY_MISMATCH" } });
  }
  return "verified";
}

/**
 * Gate for sending one unpaid invoice's payment details: staff, the verified
 * owner, or a shopper whose typed email/phone matches the invoice's payer.
 * @returns {Promise<"staff" | "verified" | "email" | "phone">}
 */
async function assertPayerOfInvoice(invoice, extra, given = {}) {
  const identity = callerIdentity(extra);
  if (identity.trust === "staff") return "staff";
  const contacts = await invoiceContactsOf(invoice);
  if (identity.trust === "verified" && ownsRecord(identity, contacts)) return "verified";
  if (!hasIdentity(given)) {
    throw toolError(
      "BAD_INPUT",
      "Ask the customer for the email or phone this invoice was sent to first; payment details " +
        "are only shared after it matches.",
      { details: { reason: "IDENTITY_REQUIRED" } },
    );
  }
  if (!contacts.emails.length && !contacts.phones.length) {
    throw toolError(
      "PRECONDITION",
      "Iugu has no email or phone on this invoice, so its payment details cannot be shared from " +
        "here. Hand off to the team.",
      { details: { reason: "NO_PAYER_IDENTITY" } },
    );
  }
  const matchedBy = matchIdentity(contacts, given);
  if (!matchedBy) {
    throw toolError(
      "PRECONDITION",
      "The email/phone given does not match this invoice. Do not share or hint at any billing " +
        "details; ask the customer to confirm the email or phone the invoice was sent to, or hand off.",
      { details: { reason: "IDENTITY_MISMATCH" } },
    );
  }
  return matchedBy;
}

module.exports = {
  resolveCustomers,
  getCustomer,
  invoiceContactsOf,
  subscriptionContactsOf,
  assertStaffOrOwner,
  assertPayerOfInvoice,
};
