/**
 * Activity tools: "write this down for the team" and "make sure someone follows up".
 *
 *   zoho_crm_add_note     resolve the contact/lead (and their deal) → POST /Notes
 *   zoho_crm_create_task  resolve the contact/lead (and their deal) → POST /Tasks
 *
 * Anyone may use them on the record with the email/phone the customer gave:
 * they only add records for the team. Attaching to a named deal reads the
 * customer's deals, so it needs staff or the verified customer. For anyone
 * else (a "blind" caller, lib/access.js) the answer is the same whether or not
 * a record has that email or phone: when none does, a lead is created for it,
 * and the note or task is labelled as unverified chat input.
 *
 * @see https://www.zoho.com/crm/developer/docs/api/v8/create-notes.html
 * @see https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, compact, norm, readDate } = require("../lib/format");
const {
  identityOf,
  customerToAnnotate,
  assertMayAccess,
  keysAsGiven,
  ownsKeys,
  labelUnverified,
} = require("../lib/access");
const { KIND, fullName, listDeals, pickDeal, shapeDeal, orgTimeZone } = require("../lib/zoho");
const { zohoPost } = require("../lib/client");

/** Zoho's task priorities, with the words people use for them (en/pt). */
const PRIORITIES = {
  highest: "Highest",
  urgent: "Highest",
  urgente: "Highest",
  maxima: "Highest",
  high: "High",
  alta: "High",
  normal: "Normal",
  medium: "Normal",
  media: "Normal",
  low: "Low",
  baixa: "Low",
  lowest: "Lowest",
  minima: "Lowest",
};

const targetKeys = {
  email: z.string().optional().describe("Customer's email address (email or phone is required)"),
  phone: z.string().optional().describe("Customer's phone number with area code"),
  record_id: z
    .string()
    .optional()
    .describe("Zoho CRM Contact or Lead id, when an earlier tool returned it"),
  deal: z
    .string()
    .optional()
    .describe("Name or id of the customer's deal to attach it to (verified customer or staff)"),
};

/** Short label on a task a blind caller asked for. */
const TASK_LABEL = "[Unverified chat input] ";

/**
 * The record (and optional deal) a note or task goes on. Staff and the
 * verified customer are told when nobody has that email/phone, so the agent
 * creates a lead with the request; for a blind caller a lead is created with
 * it, so the answer does not reveal whether a record existed.
 */
async function targetFor(identity, args) {
  // Checked before the lookup, so the refusal does not depend on whether the record exists.
  // (A verified customer may also name their own record by id: customerToAnnotate checks it.)
  const mayNameDeal =
    ownsKeys(identity, keysAsGiven(args)) ||
    (identity.trust === "verified" && Boolean(clean(args.record_id)));
  if (clean(args.deal) && !mayNameDeal) {
    throw toolError(
      "PRECONDITION",
      "NOT DONE. Only a verified customer's deals can be named. Leave out deal; the team will " +
        "see the record on the customer.",
      { details: { field: "deal" } },
    );
  }
  const found = await customerToAnnotate(identity, args);
  if (!found.record && found.blind) {
    const { email, phone } = found.keys;
    const lead = compact({
      Last_Name: email || phone,
      Email: email,
      Phone: phone,
      Lead_Source: clean(process.env.ZOHO_CRM_LEAD_SOURCE),
    });
    const created = await zohoPost("/Leads", lead);
    return { ...found, record: { ...lead, id: created.id }, module: "Leads", deal: null };
  }
  if (!found.record) {
    throw toolError(
      "NOT_FOUND",
      "No Zoho CRM contact or lead has that email or phone. Use zoho_crm_create_lead to add " +
        "them with this request.",
    );
  }
  let deal = null;
  if (clean(args.deal)) {
    if (found.module !== "Contacts") {
      throw toolError(
        "PRECONDITION",
        "This customer is a lead, and leads have no deals yet. Leave out deal to attach it to the lead.",
        { details: { field: "deal" } },
      );
    }
    assertMayAccess(identity, found.record);
    const deals = await listDeals(found.record.id);
    const picked = pickDeal(deals, args.deal);
    if (!picked.deal) {
      throw toolError(
        "BAD_INPUT",
        `No single deal of ${fullName(found.record)} matches "${args.deal}". Pass one of their ` +
          "deals by name, or leave out deal.",
        {
          details: {
            field: "deal",
            deals: (picked.candidates.length ? picked.candidates : deals)
              .slice(0, 8)
              .map(shapeDeal),
          },
        },
      );
    }
    deal = picked.deal;
  }
  return { ...found, deal };
}

/** "on Ana Lima's contact" / "on the deal Acme – chat" / "on their record". */
function placeOf(found) {
  if (found.deal) return `on the deal "${found.deal.Deal_Name}"`;
  return found.visible ? `on ${fullName(found.record)}'s ${KIND[found.module]}` : "on their record";
}

function registerActivityTools(server) {
  server.tool(
    "zoho_crm_add_note",
    "Add an internal note to the customer's Zoho CRM record (their contact, or lead), or to one " +
      "of their deals: what they asked, what was agreed, details the team should know. Works " +
      "for any visitor with the email or phone they gave; attaching to a deal needs a verified " +
      "customer or staff. Notes are for the team, never shown to the customer.",
    {
      ...targetKeys,
      note: z.string().describe("The note, in plain text"),
      title: z.string().optional().describe('Short title, e.g. "Asked about SSO" (optional)'),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const text = clean(args.note);
      if (!text) {
        throw toolError("BAD_INPUT", "Write the note text.", { details: { field: "note" } });
      }
      const found = await targetFor(identity, args);
      const parent = found.deal
        ? { module: { api_name: "Deals" }, id: found.deal.id }
        : { module: { api_name: found.module }, id: found.record.id };
      const created = await zohoPost(
        "/Notes",
        compact({
          Parent_Id: parent,
          Note_Title: clean(args.title),
          Note_Content: found.blind ? labelUnverified(text) : text,
        }),
      );
      return {
        added: true,
        noteId: created.id,
        summary: `Added the note ${placeOf(found)} in Zoho CRM.`,
      };
    }),
  );

  server.tool(
    "zoho_crm_create_task",
    "Create a follow-up task in Zoho CRM for the team (call back, send a quote, check on an " +
      "issue), linked to the customer's contact or lead and optionally one of their deals. Due " +
      'date accepts "tomorrow", "in 3 days", "friday", DD/MM/YYYY or YYYY-MM-DD (default ' +
      "tomorrow, in the CRM's time zone). Works for any visitor with the email or phone they gave.",
    {
      ...targetKeys,
      subject: z.string().describe('What to do, e.g. "Call Ana back about the annual plan"'),
      due_date: z
        .string()
        .optional()
        .describe('When, e.g. "tomorrow" or 2026-12-24 (default tomorrow)'),
      priority: z
        .string()
        .optional()
        .describe("Highest, High, Normal, Low or Lowest (default: Zoho's default)"),
      description: z.string().optional().describe("Details for whoever does the task"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const subject = clean(args.subject);
      if (!subject) {
        throw toolError("BAD_INPUT", "Say what the task is (subject).", {
          details: { field: "subject" },
        });
      }
      let priority;
      if (clean(args.priority)) {
        priority = PRIORITIES[norm(args.priority)];
        if (!priority) {
          throw toolError("BAD_INPUT", "Priority must be Highest, High, Normal, Low or Lowest.", {
            details: { field: "priority" },
          });
        }
      }
      const timeZone = await orgTimeZone();
      const dueDate = readDate(args.due_date, {
        field: "due_date",
        timeZone,
        fallback: "tomorrow",
      });
      const found = await targetFor(identity, args);

      // Contacts link through Who_Id; a lead or a deal through What_Id + $se_module.
      const links =
        found.module === "Contacts"
          ? {
              Who_Id: { id: found.record.id },
              ...(found.deal ? { What_Id: { id: found.deal.id }, $se_module: "Deals" } : {}),
            }
          : { What_Id: { id: found.record.id }, $se_module: "Leads" };
      const created = await zohoPost(
        "/Tasks",
        compact({
          Subject: found.blind ? TASK_LABEL + subject : subject,
          Due_Date: dueDate,
          Priority: priority,
          Description: found.blind
            ? labelUnverified(clean(args.description) || subject)
            : clean(args.description),
          ...links,
        }),
      );
      return {
        created: true,
        taskId: created.id,
        dueDate,
        summary: `Created the task "${subject}" ${placeOf(found)}, due ${dueDate}${timeZone ? ` (${timeZone})` : ""}.`,
      };
    }),
  );
}

module.exports = { registerActivityTools };
