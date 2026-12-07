/**
 * Customer tool: who is this customer and what have they asked us before.
 *
 *   helpscout_find_customer   GET /v3/customers/search (email) → GET /v2/customers/{id}
 *                             + GET /v2/conversations?query=(customerIds:{id})&status=all
 *
 * @see https://developer.helpscout.com/mailbox-api/endpoints/customers/search-v3/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/customers/get/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/list/
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, verifiedEmail } = require("@hay/plugin-sdk/identity");
const { handle, compact } = require("../lib/format");
const { hsGet } = require("../lib/client");
const {
  searchCustomersByEmail,
  shapeConversation,
  cleanEmail,
} = require("../lib/helpscout");

const MAX_CONVERSATIONS = 5;

function shapeCustomer(customer, { staff }) {
  const embedded = customer._embedded || {};
  return compact({
    id: customer.id,
    name: [customer.firstName, customer.lastName].filter(Boolean).join(" ") || null,
    emails: (embedded.emails || []).map((e) => e.value).filter(Boolean),
    phones: (embedded.phones || []).map((p) => p.value).filter(Boolean),
    jobTitle: customer.jobTitle,
    organization: customer.organization,
    location: customer.location,
    conversationCount: customer.conversationCount,
    createdAt: customer.createdAt,
    // "Background" is the team's private note about the customer.
    teamNotes: staff ? customer.background : undefined,
  });
}

function registerCustomerTools(server) {
  server.tool(
    "helpscout_find_customer",
    "Look up a customer in Help Scout by email: their profile (name, emails, phones, company, " +
      "number of conversations) and their 5 most recent conversations (number, subject, status, " +
      "assignee, tags, dates). Use it before a hand-off to see whether the customer already has " +
      "an open conversation, or when they ask about an earlier request. Works only for the " +
      "verified customer of the conversation and returns only their own record.",
    {
      email: z
        .string()
        .describe("The customer's email address, e.g. ana@example.com."),
    },
    handle(async ({ email }, extra) => {
      const identity = callerIdentity(extra);
      const staff = identity.trust === "staff";
      const lookup = cleanEmail(verifiedEmail(identity, email && email.trim()));

      const matches = await searchCustomersByEmail(lookup);
      if (!matches.length) {
        throw toolError(
          "NOT_FOUND",
          `There is no Help Scout customer with the email ${lookup}. They have not written to ` +
            "the team before; helpscout_create_conversation creates the customer with the " +
            "conversation.",
        );
      }

      // Exact email matches are the same person; the newest profile is the main one.
      const [customer, conversations] = await Promise.all([
        hsGet(`/v2/customers/${matches[0].id}`),
        hsGet("/v2/conversations", {
          query: `(customerIds:${matches[0].id})`,
          status: "all",
          sortField: "createdAt",
          sortOrder: "desc",
        }),
      ]);

      const list = (conversations?._embedded?.conversations || [])
        .slice(0, MAX_CONVERSATIONS)
        .map((c) => shapeConversation(c, { staff }));
      const total = conversations?.page?.totalElements ?? list.length;
      const open = list.filter((c) => c.status === "active" || c.status === "pending");
      const profile = shapeCustomer(customer, { staff });

      return compact({
        customer: profile,
        otherProfileIds: matches.slice(1).map((m) => m.id),
        recentConversations: list,
        moreConversations: total > list.length ? total - list.length : undefined,
        summary:
          `${profile.name || lookup} has ${total} Help Scout conversation${total === 1 ? "" : "s"}` +
          (open.length
            ? `; open now: ${open.map((c) => `#${c.number} "${c.subject}" (${c.status})`).join(", ")}.`
            : list.length
              ? "; none is open."
              : "."),
      });
    }),
  );
}

module.exports = { registerCustomerTools };
