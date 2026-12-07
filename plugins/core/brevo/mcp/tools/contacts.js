/**
 * Contact tools: look a customer up, update their attributes, honour an email
 * opt-out.
 *
 * Endpoints:
 *   GET  /contacts/{email}?identifierType=email_id  https://developers.brevo.com/reference/get-contact-info
 *   POST /contacts                                  https://developers.brevo.com/reference/create-contact
 *   PUT  /contacts/{email}?identifierType=email_id  https://developers.brevo.com/reference/update-contact
 *        attributes (UPPERCASE names that exist in the account), emailBlacklisted; 204.
 *        Values of the wrong type are silently ignored by Brevo, so they are checked here.
 *        Changing EMAIL on a blocklisted contact lifts the blocklist, so EMAIL is never sent.
 *   GET  /contacts/attributes                       https://developers.brevo.com/reference/get-attributes
 *
 * Opt-out rule: these tools only ever set `emailBlacklisted: true`. Nothing in
 * this server sends `false`, `forceMerge` or an EMAIL change: lifting a
 * blocklist is the merchant's decision in Brevo, never the agent's.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { brevoApi } = require("../lib/client");
const { handle, text, norm, matchByName } = require("../lib/format");
const { contactEmailFor, isStaff } = require("../lib/identity");
const brevo = require("../lib/brevo");

const EMAIL_ARG = z
  .string()
  .optional()
  .describe(
    "The customer's email, e.g. ana@example.com. Optional for a verified customer (their own " +
      "email is used); required in the dashboard playground.",
  );

const MAX_ATTRIBUTES = 30;
/** Attributes Brevo computes or shares account-wide: never written by a tool. */
const READ_ONLY_CATEGORIES = new Set(["calculated", "global"]);
/** Names customers and agents use for Brevo's standard attributes. */
const ALIASES = {
  "first name": "FIRSTNAME",
  firstname: "FIRSTNAME",
  nome: "FIRSTNAME",
  prenom: "FIRSTNAME",
  "last name": "LASTNAME",
  lastname: "LASTNAME",
  surname: "LASTNAME",
  sobrenome: "LASTNAME",
  nom: "LASTNAME",
  phone: "SMS",
  mobile: "SMS",
  telefone: "SMS",
  celular: "SMS",
  whatsapp: "WHATSAPP",
};

const contactPath = (email) => `/contacts/${encodeURIComponent(email)}`;
const BY_EMAIL = { identifierType: "email_id" };

/** A contact attribute by name (case, spaces and underscores ignored) or alias. */
async function resolveAttribute(key) {
  const attributes = await brevo.getAttributes();
  const k = norm(String(key).replace(/_/g, " "));
  const alias = ALIASES[k];
  const nameOf = (a) => String(a.name).replace(/_/g, " ");
  const direct = attributes.find((a) => norm(nameOf(a)) === k || (alias && a.name === alias));
  if (direct) return direct;
  const { match, candidates } = matchByName(attributes, k, nameOf, (a) => a.name);
  if (match) return match;
  const names = (candidates.length ? candidates : attributes).slice(0, 25).map((a) => a.name);
  throw toolError(
    candidates.length > 1 ? "BAD_INPUT" : "NOT_FOUND",
    candidates.length > 1
      ? `"${key}" matches several Brevo attributes: ${names.join(", ")}. Use the exact name.`
      : `There is no contact attribute called "${key}" in Brevo. Available: ${names.join(", ")}.`,
    { details: { available: names } },
  );
}

const TRUE_WORDS = new Set(["true", "yes", "y", "sim", "s", "1", "oui"]);
const FALSE_WORDS = new Set(["false", "no", "n", "nao", "não", "0", "non"]);

/**
 * The value Brevo expects for this attribute, or BAD_INPUT naming the format.
 * Brevo drops a wrongly typed value without an error, so we refuse it instead.
 */
function attributeValue(attribute, value) {
  const name = attribute.name;
  const bad = (hint) =>
    toolError("BAD_INPUT", `"${value}" is not a valid value for ${name}. ${hint}`, {
      details: { attribute: name },
    });

  if (Array.isArray(attribute.enumeration) && attribute.enumeration.length) {
    const option = attribute.enumeration.find(
      (o) =>
        norm(o.label) === norm(value) ||
        norm(o.valueStr ?? "") === norm(value) ||
        String(o.value) === String(value).trim(),
    );
    if (!option) {
      throw bad(`Use one of: ${attribute.enumeration.map((o) => o.label).join(", ")}.`);
    }
    return Number(option.value);
  }

  switch (attribute.type) {
    case "float": {
      const n = typeof value === "number" ? value : Number(String(value).trim().replace(",", "."));
      if (!Number.isFinite(n)) throw bad("Use a number, e.g. 42 or 3.5.");
      return n;
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      const w = norm(value);
      if (TRUE_WORDS.has(w)) return true;
      if (FALSE_WORDS.has(w)) return false;
      throw bad("Use yes or no.");
    }
    case "date": {
      const s = String(value).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) {
        throw bad("Use the date as YYYY-MM-DD, e.g. 1990-04-02.");
      }
      return s;
    }
    case "multiple-choice": {
      const options = attribute.multiCategoryOptions ?? [];
      const wanted = (Array.isArray(value) ? value : String(value).split(","))
        .map((v) => String(v).trim())
        .filter(Boolean);
      const chosen = wanted.map((w) => options.find((o) => norm(o) === norm(w)));
      if (!wanted.length || chosen.some((c) => c === undefined)) {
        throw bad(`Use one or more of: ${options.join(", ")}.`);
      }
      return chosen;
    }
    default: {
      const s = Array.isArray(value) ? value.join(", ") : String(value).trim();
      if (["SMS", "WHATSAPP", "LANDLINE_NUMBER"].includes(name)) {
        const phone = s.replace(/[\s().-]/g, "");
        if (!/^(\+|00)\d{7,15}$/.test(phone)) {
          throw bad("Phone numbers need the country code, e.g. +55 11 91234-5678.");
        }
        return phone;
      }
      return s;
    }
  }
}

/** Build the `attributes` object a write sends, refusing what must not change. */
async function buildAttributes({ first_name, last_name, phone, attributes }) {
  const given = [];
  if (text(first_name) !== undefined) given.push(["FIRSTNAME", text(first_name)]);
  if (text(last_name) !== undefined) given.push(["LASTNAME", text(last_name)]);
  if (text(phone) !== undefined) given.push(["SMS", text(phone)]);
  for (const [key, value] of Object.entries(attributes ?? {})) given.push([key, value]);

  const out = {};
  const changed = [];
  for (const [key, value] of given) {
    if (norm(key) === "email") {
      throw toolError(
        "PRECONDITION",
        "The contact's email cannot be changed here. Hand the conversation to the team if the " +
          "customer wants to use another address.",
      );
    }
    const attribute = await resolveAttribute(key);
    if (attribute.name === "EMAIL") {
      throw toolError("PRECONDITION", "The contact's email cannot be changed here.");
    }
    if (READ_ONLY_CATEGORIES.has(attribute.category)) {
      throw toolError(
        "PRECONDITION",
        `${attribute.name} is calculated by Brevo and cannot be set. Leave it out.`,
      );
    }
    out[attribute.name] = attributeValue(attribute, value);
    changed.push(attribute.name);
  }
  return { attributes: out, changed };
}

async function getContact({ email }, extra) {
  const address = contactEmailFor(extra, email);
  const contact = await brevo.findContact(address);
  if (!contact) {
    return {
      found: false,
      email: address,
      summary: `${address} is not a contact in Brevo.`,
      next: "To add them (e.g. they want the newsletter), use brevo_add_to_list or brevo_update_contact.",
    };
  }
  const lists = await brevo.getLists();
  const listName = (id) => lists.find((l) => l.id === Number(id))?.name ?? `List ${id}`;
  const attrs = contact.attributes ?? {};
  const onLists = (contact.listIds ?? []).map(listName);
  const leftLists = (contact.listUnsubscribed ?? []).map(listName);
  const otherAttributes = Object.fromEntries(
    Object.entries(attrs)
      .filter(([k, v]) => !["FIRSTNAME", "LASTNAME", "SMS"].includes(k) && v !== "" && v !== null)
      .slice(0, MAX_ATTRIBUTES),
  );
  const name = [attrs.FIRSTNAME, attrs.LASTNAME].filter(Boolean).join(" ");
  const emailBlocklisted = Boolean(contact.emailBlacklisted);
  return {
    found: true,
    contact: {
      id: Number(contact.id),
      email: contact.email ?? address,
      name: name || null,
      firstName: attrs.FIRSTNAME || null,
      lastName: attrs.LASTNAME || null,
      phone: attrs.SMS ? String(attrs.SMS) : null,
      createdAt: contact.createdAt ?? null,
      modifiedAt: contact.modifiedAt ?? null,
    },
    emailBlocklisted,
    smsBlocklisted: Boolean(contact.smsBlacklisted),
    lists: onLists,
    unsubscribedLists: leftLists,
    // Other attributes are the team's own data (plan, score, flags…): staff only.
    attributes: isStaff(extra) ? otherAttributes : undefined,
    summary:
      `${name || address} is in Brevo. ` +
      (emailBlocklisted
        ? "They are blocklisted for email, so they receive no marketing emails. "
        : "They can receive emails. ") +
      (onLists.length ? `On lists: ${onLists.join(", ")}.` : "Not on any list."),
  };
}

async function updateContact({ email, first_name, last_name, phone, attributes }, extra) {
  const address = contactEmailFor(extra, email);
  const built = await buildAttributes({ first_name, last_name, phone, attributes });
  if (!built.changed.length) {
    throw toolError(
      "BAD_INPUT",
      "Nothing to change. Pass the new first_name, last_name, phone or attributes.",
    );
  }
  const existing = await brevo.findContact(address);
  if (!existing) {
    const id = await brevo.createContact({ email: address, attributes: built.attributes });
    return {
      contactId: id,
      created: true,
      updated: built.changed,
      summary: `Added ${address} to Brevo with ${built.changed.join(", ")}.`,
    };
  }
  await brevoApi("PUT", contactPath(address), {
    query: BY_EMAIL,
    body: { attributes: built.attributes },
  });
  return {
    contactId: Number(existing.id),
    created: false,
    updated: built.changed,
    summary: `Updated ${built.changed.join(", ")} for ${address} in Brevo.`,
  };
}

async function unsubscribe({ email }, extra) {
  const address = contactEmailFor(extra, email);
  const contact = await brevo.findContact(address);
  if (!contact) {
    return {
      blocklisted: false,
      summary: `${address} is not in Brevo, so they receive no emails from it.`,
    };
  }
  if (contact.emailBlacklisted) {
    return {
      blocklisted: true,
      changed: false,
      summary: `${address} is already unsubscribed from all marketing emails.`,
    };
  }
  await brevoApi("PUT", contactPath(address), {
    query: BY_EMAIL,
    body: { emailBlacklisted: true },
  });
  return {
    blocklisted: true,
    changed: true,
    summary: `Unsubscribed ${address} from all marketing emails. It takes effect immediately.`,
    next: "This cannot be undone here; only your team can lift it in Brevo if the customer asks.",
  };
}

function registerContactTools(server) {
  server.tool(
    "brevo_get_contact",
    "Find the customer's Brevo contact by email and show what a reply needs: name, phone, " +
      "whether they are blocklisted for email or SMS (unsubscribed from all marketing), the " +
      "lists they are on or left, and (staff only) their other filled-in attributes. Use it before " +
      "answering 'am I subscribed?' or 'what do you have on me?', and before changing " +
      "anything. Reports found:false when the email is not a contact.",
    { email: EMAIL_ARG },
    handle(getContact),
  );

  server.tool(
    "brevo_update_contact",
    "Create or update the customer's contact attributes (matched by email): first/last name, " +
      "phone and any other attribute your account has, named as in Brevo (any case), e.g. " +
      '{"COMPANY": "Acme", "BIRTHDAY": "1990-04-02"}. Only what you pass changes; values are ' +
      "checked against the attribute's type. Creates the contact when the email is new. The " +
      "email itself cannot be changed. For lists use brevo_add_to_list / brevo_remove_from_list.",
    {
      email: EMAIL_ARG,
      first_name: z.string().optional().describe("New first name, e.g. Ana."),
      last_name: z.string().optional().describe("New last name, e.g. Souza."),
      phone: z
        .string()
        .optional()
        .describe("New mobile number with country code, e.g. +55 11 91234-5678."),
      attributes: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
        .optional()
        .describe(
          'Other attribute values keyed by attribute name, e.g. {"COMPANY": "Acme"}. Dates as ' +
            "YYYY-MM-DD; category attributes take the option label; multiple-choice an array.",
        ),
    },
    handle(updateContact),
  );

  server.tool(
    "brevo_unsubscribe",
    "Unsubscribe the customer from ALL marketing emails ('stop emailing me', 'unsubscribe me') " +
      "by blocklisting their email in Brevo. Takes effect immediately; do it as soon as the " +
      "customer asks, without arguing. To leave only one list use brevo_remove_from_list. " +
      "This tool can never re-subscribe anyone; succeeds without change when already done.",
    { email: EMAIL_ARG },
    handle(unsubscribe),
  );
}

module.exports = { registerContactTools, resolveAttribute, attributeValue };
