/**
 * Ticket tools — the look-up, hand-off and follow-up steps of a support playbook.
 *
 *   zoho_desk_find_tickets   contacts/search (email|phone|mobile) → tickets/search?contactId
 *   zoho_desk_get_ticket     (tickets/search?ticketNumber) → GET ticket → threads → thread text
 *   zoho_desk_create_ticket  departments → POST tickets (contact created when new) → POST comments (private)
 *   zoho_desk_add_reply      GET ticket → supportEmailAddress → POST sendReply (emails the customer)
 *   zoho_desk_add_comment    GET ticket → POST comments (private)
 *   zoho_desk_update_ticket  GET ticket → PATCH ticket (status, priority)
 *
 * Every tool that opens or changes an existing ticket loads it with its
 * contact first and continues only for staff or the verified customer on it
 * (lib/desk.js loadTicket), before anything is returned or written.
 *
 * A new ticket's description, which the customer sees as their own message,
 * is a neutral line: the summary and transcript the agent wrote go in a
 * private comment. When nobody verified the caller, Zoho Desk still files the
 * ticket under the contact with the typed email/phone, so the comment starts
 * with "Identity not verified".
 *
 * Docs: https://desk.zoho.com/DeskAPIDocument (Tickets, Threads, Ticket
 * Comments, Search, Departments, SupportEmailAddress)
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, lookupFor, sameEmail, samePhone } = require("@hay/plugin-sdk/identity");
const { zdApi, dataOf } = require("../lib/client");
const { handle, norm, htmlToText, truncate, clean } = require("../lib/format");
const {
  parseStatus,
  parsePriority,
  shapeContact,
  findContacts,
  ticketsOf,
  loadTicket,
} = require("../lib/desk");
const { takeTicketSlot } = require("../lib/ticket-cap");

const ticketRef = {
  ticket: z
    .union([z.string(), z.number()])
    .describe("The ticket number the customer sees, e.g. 101 or #101."),
};

/** The customer-visible description of a ticket Hay.chat opens; the details go in a private comment. */
const NEUTRAL_DESCRIPTION =
  "Hay.chat opened this request from a chat conversation. Our team will reply here.";

const UNVERIFIED_NOTE =
  "Identity not verified: Hay.chat could not confirm that the person in the chat owns this " +
  "email/phone. Check before sharing account details.";

const PUBLIC_MESSAGES = 5;
const FULL_TEXT_MESSAGES = 3;

/** Enabled departments, for routing a new ticket. */
async function departments() {
  return dataOf(
    await zdApi("GET", "/departments", { query: { isEnabled: true, limit: 200 } }),
  );
}

/**
 * The department a new ticket goes to: the one named (exact or unique partial
 * name, or id), else the configured default, else the portal's default, else
 * the first enabled one. Ambiguous names return candidates.
 */
async function resolveDepartment(name) {
  const all = await departments();
  const wanted = clean(name) || clean(process.env.ZOHO_DESK_DEFAULT_DEPARTMENT);
  if (wanted) {
    const q = norm(wanted);
    const exact = all.filter((d) => String(d.id) === wanted || norm(d.name) === q);
    const matches = exact.length ? exact : all.filter((d) => norm(d.name).includes(q));
    if (matches.length === 1) return matches[0];
    if (clean(name)) {
      throw toolError(
        matches.length ? "BAD_INPUT" : "NOT_FOUND",
        matches.length
          ? `"${wanted}" matches more than one department. Ask which one is meant.`
          : `No department in Zoho Desk is called "${wanted}". Leave it out to use the default.`,
        { details: { departments: (matches.length ? matches : all).slice(0, 10).map((d) => d.name) } },
      );
    }
  }
  const chosen = all.find((d) => d.isDefault === true) || all[0];
  if (!chosen) {
    throw toolError(
      "PRECONDITION",
      "Zoho Desk has no enabled department to open the ticket in. Hand off to the team.",
    );
  }
  return chosen;
}

/** Plain-text messages of a ticket's latest public threads, oldest first. */
async function latestPublicMessages(ticketId) {
  const threads = dataOf(await zdApi("GET", `/tickets/${ticketId}/threads`, { query: { limit: 30 } }));
  const sent = threads.filter((t) => t.status !== "DRAFT");
  const visible = sent.filter((t) => t.visibility === "public");
  // Newest first, as Zoho Desk lists them by default.
  const latest = visible.slice(0, PUBLIC_MESSAGES);
  const full = await Promise.all(
    latest.slice(0, FULL_TEXT_MESSAGES).map((t) =>
      zdApi("GET", `/tickets/${ticketId}/threads/${t.id}`, { query: { include: "plainText" } }),
    ),
  );
  const messages = latest.map((t, i) => ({
    from: t.direction === "in" ? "customer" : "team",
    at: t.createdTime ?? null,
    text: truncate(
      full[i] ? full[i].plainText ?? htmlToText(full[i].content) : t.summary ?? "",
      1500,
    ),
  }));
  return { messages: messages.reverse(), privateThreads: sent.length - visible.length };
}

function registerTicketTools(server) {
  server.tool(
    "zoho_desk_find_tickets",
    "Find a customer's tickets in Zoho Desk by their email or phone: the contact and their 10 " +
      "most recently updated tickets (number, subject, status, priority). Returns found=false " +
      "when nobody matches. Only works for the verified customer.",
    {
      email: z.string().optional().describe("The customer's email, e.g. ana@example.com."),
      phone: z.string().optional().describe("The customer's phone or mobile, e.g. +55 11 91234-5678."),
    },
    handle(async ({ email, phone }, extra) => {
      const asked = { email: clean(email), phone: clean(phone) };
      const identity = callerIdentity(extra);
      if (identity.trust === "staff" && !asked.email && !asked.phone) {
        throw toolError("BAD_INPUT", "Give the customer's email or phone number.");
      }
      const needle = lookupFor(identity, asked);
      const contacts = await findContacts({
        email: needle.email || undefined,
        phone: needle.phone || undefined,
      });
      if (!contacts.length) {
        return {
          found: false,
          message:
            "No Zoho Desk contact has that email or phone, so there are no tickets to show. " +
            "Open one with zoho_desk_create_ticket if the customer needs the team.",
        };
      }
      if (contacts.length > 1) {
        // Only staff see the candidates: a shared phone can match other people's contacts.
        if (identity.trust !== "staff") {
          return {
            found: true,
            multiple: true,
            message:
              "More than one Zoho Desk contact has this customer's email or phone, so their " +
              "tickets cannot be told apart here. Ask for the ticket number, or hand off to the team.",
          };
        }
        return {
          found: true,
          multiple: true,
          contacts: contacts.slice(0, 10).map(shapeContact),
          message: "More than one contact matches. Ask the customer for their email to tell them apart.",
        };
      }
      const contact = contacts[0];
      const { tickets, total } = await ticketsOf(contact.id);
      return {
        found: true,
        contact: shapeContact(contact),
        tickets,
        ...(total && total > tickets.length ? { more: total - tickets.length } : {}),
        summary: tickets.length
          ? `${tickets.length} ticket(s); the latest is #${tickets[0].number} "${tickets[0].subject}" (${tickets[0].status}).`
          : "The customer has no tickets yet.",
      };
    }),
  );

  server.tool(
    "zoho_desk_get_ticket",
    "Open a Zoho Desk ticket by its number: subject, status, priority, department, whether an " +
      "agent is assigned, the customer's original message and the latest public messages of " +
      "the thread (private comments and notes are left out). Only for the verified customer on " +
      "the ticket.",
    ticketRef,
    handle(async (args, extra) => {
      const ticket = await loadTicket(args.ticket, callerIdentity(extra));
      const { messages, privateThreads } = await latestPublicMessages(ticket.id);
      return {
        ticket: {
          id: ticket.id,
          number: ticket.ticketNumber ?? null,
          subject: ticket.subject ?? null,
          status: ticket.status ?? null,
          priority: ticket.priority ?? null,
          department: ticket.department?.name ?? null,
          assigned: Boolean(ticket.assigneeId),
          assignee: ticket.assignee
            ? [ticket.assignee.firstName, ticket.assignee.lastName].filter(Boolean).join(" ") || null
            : null,
          createdAt: ticket.createdTime ?? null,
          updatedAt: ticket.modifiedTime ?? null,
          dueDate: ticket.dueDate ?? null,
          description: truncate(htmlToText(ticket.description), 2000),
        },
        latestPublicMessages: messages,
        privateThreads,
        summary:
          `Ticket #${ticket.ticketNumber} "${ticket.subject ?? ""}" is ${ticket.status}` +
          (ticket.priority ? ` (${ticket.priority} priority)` : "") +
          (ticket.assigneeId ? ", assigned to an agent." : ", not assigned to an agent yet."),
      };
    }),
  );

  server.tool(
    "zoho_desk_create_ticket",
    "Open a Zoho Desk ticket so the team can take over: a subject, a summary of what the " +
      "customer needs (written for the team) and how to reach them (email, or phone with a " +
      "name). Optionally the conversation transcript, a priority and a department. Creates the " +
      "contact when the customer is new. The summary and transcript go in a private comment; " +
      "the customer only sees a neutral line. Returns the ticket number to give the customer.",
    {
      subject: z.string().describe("One line, e.g. 'Refund for damaged mug, order #1001'."),
      summary: z
        .string()
        .describe("What the customer needs and what was already tried, written for the team."),
      email: z.string().optional().describe("The customer's email (preferred)."),
      phone: z.string().optional().describe("The customer's phone, when there is no email."),
      name: z.string().optional().describe("The customer's name, e.g. 'Ana Lima'."),
      transcript: z
        .string()
        .optional()
        .describe("The conversation so far, one 'Name: text' line per message."),
      priority: z.string().optional().describe("low, medium or high. Leave out for the default."),
      department: z
        .string()
        .optional()
        .describe("Department by name, e.g. 'Billing'. Leave out for the default department."),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const subject = args.subject.trim();
      const summary = args.summary.trim();
      if (!subject || !summary) {
        throw toolError("BAD_INPUT", "Give a subject and a summary of what the customer needs.");
      }

      // A verified customer can only open a ticket as themselves.
      let email = clean(args.email);
      let phone = clean(args.phone);
      if (identity.trust === "verified") {
        if ((email && !sameEmail(email, identity.email)) || (phone && !samePhone(phone, identity.phone))) {
          throw toolError(
            "PRECONDITION",
            "A ticket can only be opened for the verified customer in this conversation.",
          );
        }
        email = email || identity.email || undefined;
        phone = phone || identity.phone || undefined;
      }
      if (!email && !phone) {
        throw toolError(
          "BAD_INPUT",
          "Ask the customer for an email (or a phone number) so the team can reach them.",
        );
      }
      const name = clean(args.name);
      if (!email && !name) {
        throw toolError("BAD_INPUT", "Ask the customer's name: Zoho Desk needs it with a phone number.");
      }
      const priority = args.priority?.trim() ? parsePriority(args.priority) : undefined;
      const department = await resolveDepartment(args.department);

      const contact = {};
      if (name) {
        const parts = name.split(/\s+/);
        if (parts.length > 1) contact.firstName = parts.slice(0, -1).join(" ");
        contact.lastName = parts[parts.length - 1];
      } else {
        contact.lastName = email.split("@")[0];
      }
      if (email) contact.email = email.toLowerCase();
      if (phone) contact.phone = phone;

      // Nobody verified who typed this email/phone: the team must see it was not confirmed.
      const unverified = identity.trust === "none";
      const transcript = clean(args.transcript);
      const ticket = {
        subject: subject.slice(0, 255),
        departmentId: department.id,
        description: NEUTRAL_DESCRIPTION,
        channel: "Chat",
        contact,
        ...(email ? { email: email.toLowerCase() } : {}),
        ...(phone ? { phone } : {}),
        ...(priority ? { priority } : {}),
      };
      takeTicketSlot(identity, { email, phone });
      const created = await zdApi("POST", "/tickets", { body: ticket });
      const comment = [
        unverified ? UNVERIFIED_NOTE : null,
        summary,
        transcript ? `Conversation:\n${transcript}` : null,
      ]
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 65535);
      // The ticket exists from here on: a failed comment is reported, never retried as a new ticket.
      let commentAdded = false;
      if (created?.id) {
        try {
          await zdApi("POST", `/tickets/${created.id}/comments`, {
            body: { content: comment, isPublic: false, contentType: "plainText" },
          });
          commentAdded = true;
        } catch {
          commentAdded = false;
        }
      }
      return {
        created: true,
        ticketNumber: created?.ticketNumber ?? null,
        ticketId: created?.id ?? null,
        department: department.name,
        status: created?.status ?? null,
        identityVerified: !unverified,
        commentAdded,
        summary:
          `Opened ticket #${created?.ticketNumber} in ${department.name}. The team will follow up` +
          (email ? ` by email at ${email}.` : ` by phone at ${phone}.`) +
          (commentAdded
            ? ""
            : " The summary could not be saved as a private comment; add it with zoho_desk_add_comment."),
      };
    }),
  );

  server.tool(
    "zoho_desk_add_reply",
    "Send a public reply on a Zoho Desk ticket. Zoho Desk emails it to the customer from the " +
      "department's support address and it shows in the ticket's thread. Write it as the " +
      "message the customer will read. Only for the verified customer on the ticket.",
    {
      ...ticketRef,
      message: z.string().describe("The reply the customer will receive."),
    },
    handle(async (args, extra) => {
      const message = args.message.trim();
      if (!message) throw toolError("BAD_INPUT", "The reply is empty.");
      const ticket = await loadTicket(args.ticket, callerIdentity(extra));
      const to = ticket.email || ticket.contact?.email;
      if (!to) {
        throw toolError(
          "PRECONDITION",
          `Ticket #${ticket.ticketNumber} has no customer email to reply to. Leave a private ` +
            "comment for the team with zoho_desk_add_comment instead.",
        );
      }
      const addresses = dataOf(
        await zdApi("GET", "/supportEmailAddress", {
          query: { departmentId: ticket.departmentId, limit: 10 },
        }),
      );
      const from = addresses.find((a) => a.address)?.address;
      if (!from) {
        throw toolError(
          "PRECONDITION",
          `The ticket's department has no support email address in Zoho Desk, so a reply cannot ` +
            "be emailed. Leave a private comment with zoho_desk_add_comment and hand off.",
        );
      }
      const sent = await zdApi("POST", `/tickets/${ticket.id}/sendReply`, {
        body: {
          channel: "EMAIL",
          to,
          fromEmailAddress: from,
          contentType: "plainText",
          content: message,
        },
      });
      return {
        sent: true,
        ticketNumber: ticket.ticketNumber,
        threadId: sent?.id ?? null,
        summary: `Replied on ticket #${ticket.ticketNumber}; Zoho Desk emails it to the customer.`,
      };
    }),
  );

  server.tool(
    "zoho_desk_add_comment",
    "Add a private comment to a Zoho Desk ticket. Only the team sees it; the customer is not " +
      "emailed. Use it to hand context to the agent who picks the ticket up. Only for the " +
      "verified customer on the ticket.",
    {
      ...ticketRef,
      comment: z.string().describe("The comment for the team, e.g. 'Customer confirmed the address'."),
    },
    handle(async (args, extra) => {
      const comment = args.comment.trim();
      if (!comment) throw toolError("BAD_INPUT", "The comment is empty.");
      const ticket = await loadTicket(args.ticket, callerIdentity(extra));
      const created = await zdApi("POST", `/tickets/${ticket.id}/comments`, {
        body: { content: comment, isPublic: false, contentType: "plainText" },
      });
      return {
        added: true,
        ticketNumber: ticket.ticketNumber,
        commentId: created?.id ?? null,
        summary: `Added a private comment to ticket #${ticket.ticketNumber}.`,
      };
    }),
  );

  server.tool(
    "zoho_desk_update_ticket",
    "Change a Zoho Desk ticket's status (open, on hold, escalated, closed) and/or priority " +
      "(low, medium, high). Closing a ticket may send the customer Zoho Desk's closure email. " +
      "Only for the verified customer on the ticket.",
    {
      ...ticketRef,
      status: z.string().optional().describe("open, on hold, escalated or closed."),
      priority: z.string().optional().describe("low, medium or high."),
    },
    handle(async (args, extra) => {
      const status = args.status?.trim() ? parseStatus(args.status) : undefined;
      const priority = args.priority?.trim() ? parsePriority(args.priority) : undefined;
      if (!status && !priority) {
        throw toolError("BAD_INPUT", "Say what to change: the status or the priority.");
      }
      const ticket = await loadTicket(args.ticket, callerIdentity(extra));
      const change = {};
      if (status && status !== ticket.status) change.status = status;
      if (priority && priority !== ticket.priority) change.priority = priority;
      if (!Object.keys(change).length) {
        return {
          updated: false,
          ticketNumber: ticket.ticketNumber,
          status: ticket.status,
          priority: ticket.priority,
          summary: `Ticket #${ticket.ticketNumber} already has that ${status ? "status" : "priority"}.`,
        };
      }
      const updated = await zdApi("PATCH", `/tickets/${ticket.id}`, { body: change });
      const parts = [
        change.status ? `status ${updated?.status ?? change.status}` : null,
        change.priority ? `priority ${updated?.priority ?? change.priority}` : null,
      ].filter(Boolean);
      return {
        updated: true,
        ticketNumber: ticket.ticketNumber,
        status: updated?.status ?? change.status ?? ticket.status,
        priority: updated?.priority ?? change.priority ?? ticket.priority,
        summary: `Updated ticket #${ticket.ticketNumber}: ${parts.join("; ")}.`,
      };
    }),
  );
}

module.exports = { registerTicketTools };
