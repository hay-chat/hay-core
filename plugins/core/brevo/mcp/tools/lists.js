/**
 * List tools: add the customer to a list they asked for, take them off one.
 *
 * Endpoints:
 *   POST /contacts/lists/{listId}/contacts/add     https://developers.brevo.com/reference/add-contact-to-list
 *   POST /contacts/lists/{listId}/contacts/remove  https://developers.brevo.com/reference/remove-contact-from-list
 *        body { emails: [...] }; 201 { contacts: { success: [...], failure: [...] } }
 *   POST /contacts (new contact, with listIds)     https://developers.brevo.com/reference/create-contact
 *
 * Adding never lifts an email blocklist: a blocklisted contact is refused before
 * any write, and told to sign up again through the merchant's own form.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { brevoApi } = require("../lib/client");
const { handle, text } = require("../lib/format");
const { contactEmailFor, consentEmailFor } = require("../lib/identity");
const brevo = require("../lib/brevo");

const EMAIL_ARG = z
  .string()
  .optional()
  .describe(
    "The customer's email, e.g. ana@example.com. Optional for a verified customer (their own " +
      "email is used); required in the dashboard playground.",
  );

/** The `failure` entries of an add/remove answer (Brevo nests them inconsistently). */
function failures(res) {
  const nested = res?.contacts?.failure;
  const top = res?.failure;
  return [...(Array.isArray(nested) ? nested : []), ...(Array.isArray(top) ? top : [])].map((f) =>
    String(f).toLowerCase(),
  );
}

async function addToList({ email, list }, extra) {
  const address = consentEmailFor(extra, email);
  const name = text(list);
  if (!name) throw toolError("BAD_INPUT", "Which list? Pass its name, e.g. Newsletter.");
  const target = await brevo.resolveList(name);
  const contact = await brevo.findContact(address);

  if (!contact) {
    const id = await brevo.createContact({ email: address, listIds: [target.id] });
    return {
      list: target.name,
      contactId: id,
      contactCreated: true,
      summary: `Added ${address} to Brevo and to the list ${target.name}.`,
    };
  }
  if (contact.emailBlacklisted) {
    throw toolError(
      "PRECONDITION",
      `NOT DONE. ${address} unsubscribed from all emails earlier (blocklisted in Brevo), and ` +
        "this connection never lifts that. Ask them to sign up again through your website " +
        "form, or hand the conversation to the team.",
    );
  }
  if ((contact.listIds ?? []).map(Number).includes(target.id)) {
    return {
      list: target.name,
      alreadyOnList: true,
      summary: `${address} is already on ${target.name}.`,
    };
  }
  const res = await brevoApi("POST", `/contacts/lists/${target.id}/contacts/add`, {
    body: { emails: [address] },
  });
  if (failures(res).includes(address)) {
    throw toolError(
      "PROVIDER_REFUSED",
      `Brevo did not add ${address} to ${target.name}. Hand the conversation to the team.`,
    );
  }
  return {
    list: target.name,
    contactCreated: false,
    summary: `Added ${address} to the list ${target.name}.`,
  };
}

async function removeFromList({ email, list }, extra) {
  const address = contactEmailFor(extra, email);
  const name = text(list);
  if (!name) {
    throw toolError(
      "BAD_INPUT",
      "Which list? Pass its name, e.g. Newsletter. To stop all marketing emails use " +
        "brevo_unsubscribe.",
    );
  }
  const target = await brevo.resolveList(name);
  const contact = await brevo.findContact(address);
  if (!contact || !(contact.listIds ?? []).map(Number).includes(target.id)) {
    return {
      list: target.name,
      removed: false,
      summary: `${address} is not on ${target.name}, so there is nothing to remove.`,
    };
  }
  const res = await brevoApi("POST", `/contacts/lists/${target.id}/contacts/remove`, {
    body: { emails: [address] },
  });
  if (failures(res).includes(address)) {
    throw toolError(
      "PROVIDER_REFUSED",
      `Brevo did not remove ${address} from ${target.name}. Hand the conversation to the team.`,
    );
  }
  return {
    list: target.name,
    removed: true,
    summary: `Removed ${address} from the list ${target.name}.`,
    next: "Other lists still send. If they want no marketing emails at all, use brevo_unsubscribe.",
  };
}

function registerListTools(server) {
  server.tool(
    "brevo_add_to_list",
    "Add the customer to one of your Brevo lists (e.g. Newsletter) when THEY ask to receive " +
      "it. Only for the verified customer's own email (not in the playground). Creates the " +
      "contact if the email is new. List names are matched leniently; " +
      "ambiguous or unknown names return the available lists. Someone who unsubscribed from " +
      "all emails is refused (never re-subscribed here) and should sign up through your form.",
    {
      email: EMAIL_ARG,
      list: z.string().describe("List name or id, e.g. Newsletter."),
    },
    handle(addToList),
  );

  server.tool(
    "brevo_remove_from_list",
    "Take the customer off one of your Brevo lists, e.g. 'I don't want the product updates'. " +
      "Other lists keep sending; for 'stop all emails' use brevo_unsubscribe. Succeeds without " +
      "change when they are not on the list.",
    {
      email: EMAIL_ARG,
      list: z.string().describe("List name or id to leave, e.g. Product updates."),
    },
    handle(removeFromList),
  );
}

module.exports = { registerListTools };
