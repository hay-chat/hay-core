/**
 * Lead capture: turn a chat with a new prospect into a Bitrix24 lead for the
 * sales team, without creating duplicates.
 *
 * crm.lead.add: https://apidocs.bitrix24.com/api-reference/crm/leads/crm-lead-add.html
 *
 * Anyone may use it. For a "blind" caller (neither staff nor the verified
 * customer with that email or phone, lib/access.js) the answer is the same
 * whether or not they already had an open lead, and their message is labelled
 * as unverified chat input.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { bitrix } = require("../lib/client");
const { ok, fail } = require("../lib/format");
const { ENTITY, findIds, getLead } = require("../lib/crm");
const {
  identityOf,
  keysAsGiven,
  requireKey,
  canSee,
  ownsKeys,
  labelUnverified,
} = require("../lib/access");

/** The one answer a blind caller gets, whatever was in Bitrix24. */
const PASSED_ON = {
  passedOn: true,
  summary: "Passed the request to the sales team in Bitrix24. Tell the customer the team will contact them.",
};

/** "Ana Maria Souza" → { NAME: "Ana Maria", LAST_NAME: "Souza" }. */
function splitName(name) {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return { NAME: parts[0] };
  return { NAME: parts.slice(0, -1).join(" "), LAST_NAME: parts[parts.length - 1] };
}

function registerLeadTools(server) {
  server.tool(
    "bitrix24_create_lead",
    "Capture a new prospect from the chat as a Bitrix24 lead for the sales team (name, email " +
      "and/or phone, what they want). If they already have an open lead, the message is added " +
      "to it instead of creating a duplicate. Links the lead to their contact when one exists.",
    {
      name: z.string().describe("Customer's name, e.g. 'Ana Souza'."),
      email: z.string().optional().describe("Customer's email, e.g. 'ana@example.com'."),
      phone: z.string().optional().describe("Customer's phone, e.g. '+55 11 98765-4321'."),
      title: z
        .string()
        .optional()
        .describe("Short lead title, e.g. 'Quote for 20 office chairs'. Defaults to the name."),
      message: z
        .string()
        .optional()
        .describe("What the customer wants, in their words, for the sales team."),
      company: z.string().optional().describe("Customer's company name, if they gave it."),
    },
    async (args, extra) => {
      try {
        const identity = identityOf(extra);
        const name = args.name?.trim();
        if (!name) throw toolError("BAD_INPUT", "Ask the customer for their name first.");
        const keys = keysAsGiven(args);
        requireKey(keys);
        const message = args.message?.trim();
        const blind = !ownsKeys(identity, keys);

        const { contactIds, leadIds } = await findIds(keys);

        // An open lead already exists: add the message to it rather than duplicate.
        for (const leadId of [...leadIds].sort((a, b) => b - a)) {
          const lead = await getLead(leadId);
          if (lead.STATUS_SEMANTIC_ID === "S" || lead.STATUS_SEMANTIC_ID === "F") continue;
          if (message) {
            // https://apidocs.bitrix24.com/api-reference/crm/timeline/comments/crm-timeline-comment-add.html
            await bitrix("crm.timeline.comment.add", {
              fields: {
                ENTITY_TYPE_ID: ENTITY.LEAD,
                ENTITY_ID: leadId,
                COMMENT: blind
                  ? labelUnverified(`New message from the chat (${name}):\n${message}`)
                  : `New message from the chat (${name}):\n${message}`,
              },
            });
          }
          if (blind) return ok(PASSED_ON);
          const visible = canSee(identity, lead);
          return ok({
            created: false,
            ...(visible ? { leadId } : {}),
            summary:
              "This customer already has an open request with the sales team" +
              (message ? "; their message was added to it." : ".") +
              " Tell them the team will get back to them.",
          });
        }

        const fields = {
          TITLE: args.title?.trim() || name,
          ...splitName(name),
          OPENED: "Y",
          SOURCE_DESCRIPTION: "Website chat",
        };
        if (keys.email) fields.EMAIL = [{ VALUE: keys.email, VALUE_TYPE: "WORK" }];
        if (keys.phone) fields.PHONE = [{ VALUE: keys.phone, VALUE_TYPE: "WORK" }];
        if (message) fields.COMMENTS = blind ? labelUnverified(message) : message;
        if (args.company?.trim()) fields.COMPANY_TITLE = args.company.trim();
        // Exactly one contact with that email/phone: link it (marks a returning customer).
        if (contactIds.length === 1) fields.CONTACT_ID = contactIds[0];

        const reply = await bitrix("crm.lead.add", {
          fields,
          // Notifies the responsible person.
          params: { REGISTER_SONET_EVENT: "Y" },
        });
        const leadId = Number(reply.result);
        if (blind) return ok(PASSED_ON);
        return ok({
          created: true,
          leadId,
          summary: `Created lead "${fields.TITLE}" (#${leadId}) in Bitrix24 for the sales team.`,
          next: "Tell the customer the team will contact them. Use bitrix24_add_comment to add more details.",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerLeadTools, splitName };
