/**
 * Customer tools — "who is this customer and what have they asked us before?"
 *
 *   movidesk_find_customer  GET /persons?$filter=Emails/any(...) → GET /tickets?$filter=clients/any(...)
 *
 * Customer data: core runs it only for a verified customer, and it returns
 * only that customer's own record (see @hay/plugin-sdk/identity). Movidesk's
 * people filter is documented for email only, so lookups are by email.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor } = require("@hay/plugin-sdk/identity");
const { handle } = require("../lib/format");
const {
  cleanEmail,
  findPeopleByEmail,
  shapePerson,
  isClient,
  recentTickets,
} = require("../lib/movidesk");

function registerCustomerTools(server) {
  server.tool(
    "movidesk_find_customer",
    "Find a customer in Movidesk by email. Returns the customer (name, emails, phones, " +
      "organizations) and their 5 most recently updated tickets from the last 90 days (number, " +
      "subject, status), so the next step needs no extra lookup. Returns found=false when " +
      "nobody matches.",
    {
      email: z
        .string()
        .optional()
        .describe(
          "The customer's email, e.g. ana@example.com. Not needed for a verified customer.",
        ),
    },
    handle(async ({ email }, extra) => {
      const identity = callerIdentity(extra);
      const asked = email?.trim() || undefined;
      if (identity.trust === "staff" && !asked) {
        throw toolError("BAD_INPUT", "Give the customer's email.");
      }
      const needle = lookupFor(identity, { email: asked });
      if (!needle.email) {
        throw toolError(
          "PRECONDITION",
          "Movidesk customers can only be looked up by email, and this customer has none on " +
            "file. Ask for the email they use with support, or hand off to the team.",
        );
      }
      const people = (await findPeopleByEmail(cleanEmail(needle.email))).filter(isClient);
      if (!people.length) {
        return {
          found: false,
          message:
            "No Movidesk customer has that email. Ask the customer which email they used when " +
            "they contacted support, or open a ticket with movidesk_create_ticket.",
        };
      }
      if (people.length > 1) {
        return {
          found: true,
          multiple: true,
          customers: people.map(shapePerson),
          message:
            "More than one Movidesk customer has this email. Ask the customer for the ticket " +
            "number to continue.",
        };
      }
      const person = people[0];
      return {
        found: true,
        customer: shapePerson(person),
        recentTickets: await recentTickets(person.id),
      };
    }),
  );
}

module.exports = { registerCustomerTools };
