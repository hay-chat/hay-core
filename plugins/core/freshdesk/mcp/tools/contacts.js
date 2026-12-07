/**
 * Contact tools — "who is this customer and what have they asked us before?"
 *
 *   freshdesk_find_contact  GET /contacts?email|phone|mobile → GET /tickets?requester_id
 *
 * Customer data: core runs it only for a verified customer, and it returns
 * only that customer's contact (see @hay/plugin-sdk/identity).
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor } = require("@hay/plugin-sdk/identity");
const { handle } = require("../lib/format");
const { findContacts, shapeContact, recentTickets } = require("../lib/freshdesk");

function registerContactTools(server) {
  server.tool(
    "freshdesk_find_contact",
    "Find a customer in Freshdesk by email or phone. Returns the contact (name, emails, phones, " +
      "company) and their 5 most recently updated tickets (number, subject, status, priority) so " +
      "the next step needs no extra lookup. Returns found=false when nobody matches.",
    {
      email: z.string().optional().describe("The customer's email, e.g. ana@example.com."),
      phone: z
        .string()
        .optional()
        .describe("The customer's phone or mobile number, e.g. +55 11 91234-5678."),
    },
    handle(async ({ email, phone }, extra) => {
      const asked = { email: email?.trim() || undefined, phone: phone?.trim() || undefined };
      const identity = callerIdentity(extra);
      if (identity.trust === "staff" && !asked.email && !asked.phone) {
        throw toolError("BAD_INPUT", "Give the customer's email or phone number.");
      }
      const needle = lookupFor(identity, asked);
      const contacts = await findContacts(needle);
      if (!contacts.length) {
        return {
          found: false,
          message:
            "No Freshdesk contact has that email or phone. Ask the customer which email they " +
            "used when they wrote to support, or open a ticket with freshdesk_create_ticket.",
        };
      }
      if (contacts.length > 1) {
        return {
          found: true,
          multiple: true,
          contacts: contacts.slice(0, 10).map(shapeContact),
          message:
            "More than one contact matches. Ask the customer for their email to tell them apart.",
        };
      }
      const contact = contacts[0];
      return {
        found: true,
        contact: shapeContact(contact),
        recentTickets: await recentTickets(contact.id),
      };
    }),
  );
}

module.exports = { registerContactTools };
