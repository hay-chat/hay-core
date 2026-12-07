/**
 * Customer tools: who is this person in Intercom and what have they talked to the team about.
 *
 *   intercom_find_customer   POST /contacts/search (email | phone) or GET /contacts/{id},
 *                            then POST /conversations/search (contact_ids)
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor, assertOwnsRecord } = require("@hay/plugin-sdk/identity");
const { handle } = require("../lib/format");
const { IntercomApiError, intercom } = require("../lib/client");
const {
  cleanEmail,
  cleanPhone,
  searchContacts,
  byBestMatch,
  getContact,
  nameLookups,
  shapeContact,
  shapeConversationSummary,
} = require("../lib/intercom");

const MAX_CONVERSATIONS = 5;

async function contactById(id) {
  try {
    return await getContact(id);
  } catch (err) {
    if (err instanceof IntercomApiError && err.status === 404) {
      throw toolError("NOT_FOUND", `There is no Intercom contact ${id}. Search by email instead.`);
    }
    throw err;
  }
}

async function recentConversations(contactId) {
  const result = await intercom("POST", "/conversations/search", {
    body: {
      query: { field: "contact_ids", operator: "=", value: contactId },
      sort: { field: "updated_at", order: "descending" },
      pagination: { per_page: MAX_CONVERSATIONS },
    },
  });
  return {
    conversations: result?.conversations || [],
    total: typeof result?.total_count === "number" ? result.total_count : null,
  };
}

function registerCustomerTools(server) {
  server.tool(
    "intercom_find_customer",
    "Find a customer in Intercom by email or phone (or Intercom contact id) and see their " +
      "profile and their most recent conversations with the team: status (open, closed, " +
      "snoozed), who it is assigned to, tags and ticket state. Use it before handing off, to " +
      "see whether the customer already has an open conversation, and to get the conversation " +
      "id the other Intercom tools take. Runs only for the verified customer of this " +
      "conversation (their own email/phone) or for staff.",
    {
      email: z.string().optional().describe("The customer's email, e.g. ana@example.com."),
      phone: z
        .string()
        .optional()
        .describe("The customer's phone as stored in Intercom, e.g. +351912345678."),
      contact_id: z
        .string()
        .optional()
        .describe("Intercom contact id (24 characters), if you already have it."),
    },
    handle(async ({ email, phone, contact_id: contactId }, extra) => {
      const identity = callerIdentity(extra);
      let contact;
      let others = [];

      if (contactId && contactId.trim()) {
        contact = await contactById(contactId.trim());
        assertOwnsRecord(identity, { emails: [contact.email], phones: [contact.phone] });
      } else {
        const asked = { email: cleanEmail(email), phone: cleanPhone(phone) };
        if (!asked.email && !asked.phone) {
          throw toolError("BAD_INPUT", "Give the customer's email or phone to look them up.");
        }
        const lookup = lookupFor(identity, asked);
        const searchBy = lookup.email
          ? { email: cleanEmail(lookup.email) }
          : { phone: cleanPhone(lookup.phone) };
        const matches = (await searchContacts(searchBy)).sort(byBestMatch);
        if (!matches.length) {
          throw toolError(
            "NOT_FOUND",
            `Intercom has no contact with ${searchBy.email || searchBy.phone}. Ask the customer ` +
              "whether they wrote in with another email. To pass them to the team, " +
              "intercom_hand_off_to_team creates the contact.",
          );
        }
        [contact, ...others] = matches;
      }

      const [{ conversations, total }, names] = await Promise.all([
        recentConversations(contact.id),
        nameLookups(),
      ]);
      const shaped = conversations.map((c) => shapeConversationSummary(c, names));
      const open = shaped.filter((c) => c.status !== "closed");
      const who = contact.name || contact.email || contact.phone || contact.id;

      return {
        contact: shapeContact(contact, { staff: identity.trust === "staff" }),
        ...(others.length
          ? {
              otherMatches: others.map((c) => ({ id: c.id, name: c.name, role: c.role })),
            }
          : {}),
        conversations: shaped,
        ...(total !== null && total > shaped.length
          ? { moreConversations: total - shaped.length }
          : {}),
        summary:
          `${who} is an Intercom ${contact.role || "contact"}` +
          (shaped.length
            ? ` with ${total ?? shaped.length} conversation${(total ?? shaped.length) === 1 ? "" : "s"}` +
              (open.length
                ? `, ${open.length} not closed (latest: ${open[0].id}, ${open[0].status})`
                : ", all closed")
            : " with no conversations yet") +
          ".",
        next: open.length
          ? "Read a conversation with intercom_get_conversation before handing off, to avoid opening a duplicate."
          : undefined,
      };
    }),
  );
}

module.exports = { registerCustomerTools };
