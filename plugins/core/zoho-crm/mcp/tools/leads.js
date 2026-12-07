/**
 * Lead tool: "pass this sales question to the team".
 *
 *   zoho_crm_create_lead  Contacts + Leads search by email/phone
 *                         → existing contact or lead: add the request as a note
 *                         → nobody: POST /Leads (request in Description)
 *
 * Anyone may use it: it only adds records. An existing record is never changed,
 * and the answer reveals nothing about it unless the caller is staff or that
 * verified customer.
 *
 * Env: ZOHO_CRM_LEAD_SOURCE  optional Lead_Source value for new leads (e.g. "Chat")
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, splitName, compact } = require("../lib/format");
const { identityOf, customerToAnnotate } = require("../lib/access");
const { KIND, shapeRecord } = require("../lib/zoho");
const { zohoPost } = require("../lib/client");

const NOTE_TITLE = "Chat request";

function registerLeadTools(server) {
  server.tool(
    "zoho_crm_create_lead",
    "Turn a sales question from the chat into a Zoho CRM lead for the sales team: creates the " +
      "lead with the visitor's name, email, phone, company and what they asked. When a contact " +
      "or lead with that email or phone already exists, it adds the request to that record as a " +
      "note instead of creating a duplicate. Works for any visitor; an existing record is never " +
      "changed. Use it when someone wants pricing, a demo, a quote or to talk to sales.",
    {
      email: z.string().optional().describe("Visitor's email address (email or phone is required)"),
      phone: z.string().optional().describe("Visitor's phone number with area code"),
      name: z.string().optional().describe("Visitor's full name, e.g. Ana Lima"),
      company: z.string().optional().describe("Visitor's company, e.g. Acme Ltd"),
      job_title: z.string().optional().describe("Visitor's job title"),
      summary: z
        .string()
        .describe("What the visitor wants, in a few sentences, for the sales team"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const summaryText = clean(args.summary);
      if (!summaryText) {
        throw toolError("BAD_INPUT", "Summarise what the visitor wants for the sales team.", {
          details: { field: "summary" },
        });
      }
      // Never take a record id here: the lead is for whoever has this email or phone.
      const { record, module, keys, visible } = await customerToAnnotate(identity, {
        email: args.email,
        phone: args.phone,
      });

      if (record) {
        await zohoPost("/Notes", {
          Parent_Id: { module: { api_name: module }, id: record.id },
          Note_Title: NOTE_TITLE,
          Note_Content: summaryText,
        });
        return {
          created: false,
          existing: KIND[module],
          ...(visible
            ? { customer: shapeRecord(record, module) }
            : { customer: { note: "Added to an existing record (details not shown)." } }),
          summary:
            `This ${visible ? KIND[module] : "person"} is already in Zoho CRM, so the request was ` +
            "added to their record as a note for the sales team.",
          ...(module === "Contacts" && visible
            ? { next: "To open a sales opportunity for them, use zoho_crm_find_or_create_deal." }
            : {}),
        };
      }

      const name = clean(args.name);
      const company = clean(args.company);
      const leadSource = clean(process.env.ZOHO_CRM_LEAD_SOURCE);
      const lead = compact({
        ...(name ? splitName(name) : { Last_Name: keys.email || keys.phone }),
        Email: keys.email,
        Phone: keys.phone,
        Company: company,
        Designation: clean(args.job_title),
        Lead_Source: leadSource,
        Description: summaryText,
      });
      const created = await zohoPost("/Leads", lead);
      return {
        created: true,
        lead: shapeRecord({ ...lead, id: created.id }, "Leads"),
        summary:
          `Created a Zoho CRM lead for ${name || keys.email || keys.phone}` +
          `${company ? ` (${company})` : ""}. The sales team will follow up.`,
      };
    }),
  );
}

module.exports = { registerLeadTools };
