/**
 * Customer lookup: who is this person in Gorgias, and what have they already
 * asked the team? One tool: email → profile + most recent tickets.
 *
 * Customer data: core runs it only for a verified customer, and it only looks
 * up that customer's own email (staff in the dashboard can look up anyone).
 *
 * @see https://developers.gorgias.com/reference/list-customers
 * @see https://developers.gorgias.com/reference/list-tickets
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, verifiedEmail } = require("@hay/plugin-sdk/identity");
const { gorgias } = require("../lib/client");
const { handle } = require("../lib/format");
const {
  normalizeEmail,
  findCustomerByEmail,
  summarizeCustomer,
  summarizeTicket,
  list,
} = require("../lib/gorgias");

const RECENT_TICKETS = 5;

function registerCustomerTools(server) {
  server.tool(
    "gorgias_find_customer",
    "Find a customer in Gorgias by email and show their profile (name, emails, phones, language; " +
      "the team's note only in the dashboard) with their 5 most recently updated tickets (number, subject, status, " +
      "assignee, tags). Use it to see whether the customer already has an open ticket before " +
      "creating one. Read a ticket's messages with gorgias_get_ticket.",
    {
      email: z.string().describe('The customer\'s email address, e.g. "ana@example.com".'),
    },
    handle(async ({ email: asked }, extra) => {
      // Customer data: only the verified customer's own (see @hay/plugin-sdk/identity).
      const identity = callerIdentity(extra);
      const email = normalizeEmail(verifiedEmail(identity, asked));
      if (!email)
        throw toolError(
          "BAD_INPUT",
          `"${asked}" is not an email address. Ask the customer for it.`,
        );

      const customer = await findCustomerByEmail(email);
      if (!customer) {
        return {
          found: false,
          summary: `No Gorgias customer uses ${email}. They have not contacted the team from this address.`,
          next: "Ask whether they wrote from another email, or create a ticket with gorgias_create_ticket.",
        };
      }

      const page = await gorgias("GET", "/api/tickets", {
        query: {
          customer_id: customer.id,
          // The API includes trashed tickets unless told not to.
          trashed: false,
          limit: RECENT_TICKETS,
          order_by: "updated_datetime:desc",
        },
      });
      const tickets = list(page).map(summarizeTicket);
      const open = tickets.filter((t) => t.status !== "closed");
      const profile = summarizeCustomer(customer, { staff: identity.trust === "staff" });
      return {
        found: true,
        customer: profile,
        recentTickets: tickets,
        hasMoreTickets: Boolean(page?.meta?.next_cursor),
        summary:
          `${profile.name || email} is a Gorgias customer` +
          (tickets.length
            ? ` with ${tickets.length} recent ticket${tickets.length === 1 ? "" : "s"}` +
              (open.length
                ? `, ${open.length} still open (#${open.map((t) => t.id).join(", #")}).`
                : ", all closed.")
            : " with no tickets."),
      };
    }),
  );
}

module.exports = { registerCustomerTools };
