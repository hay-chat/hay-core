/**
 * Conversation tools: the hand-off and follow-up playbook steps.
 *
 *   helpscout_get_conversation         GET /v2/conversations?number= | /v2/conversations/{id}?embed=threads
 *   helpscout_create_conversation      GET /v2/mailboxes → POST /v2/conversations → POST …/notes → GET …/{id}
 *   helpscout_add_note                 resolve → POST /v2/conversations/{id}/notes
 *   helpscout_reply_to_customer        resolve → POST /v2/conversations/{id}/reply
 *   helpscout_assign_conversation      resolve → GET /v2/users → PATCH /v2/conversations/{id} (/assignTo)
 *   helpscout_tag_conversation         resolve → PUT /v2/conversations/{id}/tags (whole list)
 *   helpscout_set_conversation_status  resolve → PATCH /v2/conversations/{id} (/status)
 *
 * Every tool on an existing conversation checks it belongs to the customer
 * asking before reading or changing anything; staff (the dashboard) may act on
 * any conversation. Internal notes accept core's verified customer or the email
 * the customer typed; reading the thread, replies, assignment, tags and status
 * need the verified customer (conversation numbers are sequential and an email
 * is easy to know). A conversation opened for an unverified caller gets a
 * neutral customer thread (never model-written text as the customer's own
 * words), UNVERIFIED_TAG, and an "Identity not verified" note.
 *
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/create/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/update/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/tags/update/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/threads/note/
 * @see https://developer.helpscout.com/mailbox-api/endpoints/conversations/threads/reply/
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { callerIdentity, sameEmail, NOT_VERIFIED } = require("@hay/plugin-sdk/identity");
const { handle, compact, textToHtml, fold } = require("../lib/format");
const { hsWrite } = require("../lib/client");
const {
  HANDOFF_TAG,
  UNVERIFIED_TAG,
  getConversation,
  findConversation,
  assertConversationAccess,
  assertConversationOwner,
  shapeConversation,
  conversationSummary,
  normaliseStatus,
  resolveMailbox,
  resolveAssignee,
  cleanEmail,
} = require("../lib/helpscout");
const { takeHandoffSlot } = require("../lib/handoff-cap");

const MAX_TEXT = 10000;

const conversationArg = z
  .string()
  .describe(
    "The conversation number the customer sees (e.g. 1234 or #1234), or a Help Scout " +
      "conversation link.",
  );
const customerEmailArg = z
  .string()
  .optional()
  .describe(
    "Email the customer gave you. Needed when the customer is not verified: the note is only " +
      "added when it matches the conversation's customer.",
  );

/** Resolve a conversation and check the caller may add a note to it. */
async function conversationFor(reference, customerEmail, extra) {
  const identity = callerIdentity(extra);
  const conversation = await findConversation(reference);
  assertConversationAccess(identity, conversation, customerEmail);
  return { identity, conversation };
}

/**
 * Resolve a conversation only staff or its verified customer may read or change.
 * A caller nobody verified is refused before Help Scout is asked, so the answer
 * does not depend on whether the number exists.
 */
async function ownConversation(reference, extra, options) {
  const identity = callerIdentity(extra);
  if (identity.trust === "none") throw toolError("PRECONDITION", NOT_VERIFIED);
  const conversation = await findConversation(reference, options);
  assertConversationOwner(identity, conversation);
  return { identity, conversation };
}

/** Appended to the descriptions of tools that need the verified customer. */
const ONLY_VERIFIED = " Only on the verified customer's own conversations.";

/** The customer thread of a conversation opened for someone nobody verified. */
const UNVERIFIED_REQUEST =
  "Request received through the website chat. Our team will reply to this email.";

function requireText(value, what) {
  const text = String(value ?? "").trim();
  if (!text) throw toolError("BAD_INPUT", `The ${what} is empty. Write what should be sent.`);
  if (text.length > MAX_TEXT) {
    throw toolError("BAD_INPUT", `The ${what} is too long (max ${MAX_TEXT} characters). Shorten it.`);
  }
  return text;
}

function splitName(name) {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return {};
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") || undefined };
}

/** Tags as Help Scout stores them: trimmed, lower-case, no duplicates. */
function cleanTags(tags) {
  const list = (Array.isArray(tags) ? tags : String(tags ?? "").split(","))
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(list)];
}

function registerConversationTools(server) {
  server.tool(
    "helpscout_get_conversation",
    "Open a Help Scout conversation by its number (e.g. #1234) or link: status (active, " +
      "pending, closed), assignee, tags, dates and the latest messages. Use it when a customer " +
      "asks about the state of a request they already made." +
      ONLY_VERIFIED,
    { conversation: conversationArg },
    handle(async ({ conversation }, extra) => {
      const { identity, conversation: found } = await ownConversation(conversation, extra, {
        threads: true,
      });
      const shaped = shapeConversation(found, { staff: identity.trust === "staff", threads: true });
      return { conversation: shaped, summary: conversationSummary(shaped) };
    }),
  );

  server.tool(
    "helpscout_create_conversation",
    "Hand the customer over to the human team: create a Help Scout conversation for them with " +
      "their request, and an internal note with your summary of the case (what they want, what " +
      "you already checked or tried, order numbers). The team replies from Help Scout to the " +
      "customer's email. Check helpscout_find_customer first when the customer is verified: " +
      `if they already have an open conversation, add a note to it instead. Tagged "${HANDOFF_TAG}". ` +
      "When the customer is not verified, the conversation is tagged " +
      `"${UNVERIFIED_TAG}" and their message goes in the internal note, not in their name.`,
    {
      customer_email: z.string().describe("The customer's email, where the team will reply."),
      customer_name: z.string().optional().describe("The customer's name, e.g. Ana Lima."),
      subject: z
        .string()
        .describe("Short subject the team sees in the inbox, e.g. \"Refund for order 4127\"."),
      summary: z
        .string()
        .describe(
          "Internal note for the team: what the customer wants, what you checked or tried, and " +
            "anything they need to act (order numbers, dates). Not sent to the customer.",
        ),
      customer_message: z
        .string()
        .optional()
        .describe(
          "The customer's request in their own words. Defaults to the summary when not given.",
        ),
      inbox: z
        .string()
        .optional()
        .describe(
          "Help Scout inbox name or id. Defaults to the inbox set in the plugin settings, or " +
            "the only inbox.",
        ),
      tags: z
        .array(z.string())
        .optional()
        .describe(`Extra tags, e.g. ["refund"]. "${HANDOFF_TAG}" is always added.`),
    },
    handle(
      async (
        { customer_email, customer_name, subject, summary, customer_message, inbox, tags },
        extra,
      ) => {
        const identity = callerIdentity(extra);
        const email = cleanEmail(customer_email, "customer email");
        // A verified customer can only hand off as themselves.
        if (identity.trust === "verified" && identity.email && !sameEmail(identity.email, email)) {
          throw toolError(
            "PRECONDITION",
            "That is not the verified customer's email. Create the conversation with the email " +
              "they are verified with.",
          );
        }
        // Help Scout files the conversation under the existing customer with
        // this email; when nobody confirmed the caller owns it, nothing
        // model-written is posted in that customer's name.
        const unverified =
          identity.trust !== "staff" &&
          !(identity.trust === "verified" && sameEmail(identity.email, email));
        const title = requireText(subject, "subject").slice(0, 200);
        const note = requireText(summary, "summary");
        const message = customer_message?.trim() ? requireText(customer_message, "message") : note;
        const mailbox = await resolveMailbox(inbox);
        const name = splitName(customer_name);

        // Anyone may ask for a hand-off (it runs without approval), so cap them.
        takeHandoffSlot(identity, email, unverified);
        const created = await hsWrite("POST", "/v2/conversations", {
          subject: title,
          type: "email",
          mailboxId: mailbox.id,
          status: "active",
          customer: compact({ email, ...name }),
          threads: [
            {
              type: "customer",
              customer: { email },
              text: textToHtml(unverified ? UNVERIFIED_REQUEST : message),
            },
          ],
          tags: cleanTags([HANDOFF_TAG, ...(unverified ? [UNVERIFIED_TAG] : []), ...(tags || [])]),
        });
        const id = created.resourceId;
        if (!id) {
          throw toolError(
            "OUTCOME_UNKNOWN",
            "Help Scout accepted the conversation but did not say which one it is. Check with " +
              "helpscout_find_customer before creating another.",
          );
        }

        // The summary goes in as a note after the customer's message, so the
        // team reads it first and the customer never sees it.
        const noteText = [
          "Handed off by the Hay.chat AI agent.",
          unverified
            ? "Identity not verified: Hay.chat could not confirm that the person in the chat " +
              "owns this email. Check before sharing account details."
            : null,
          note,
          unverified && message !== note ? `Customer's request:\n${message}` : null,
        ]
          .filter(Boolean)
          .join("\n\n");
        let noteAdded = true;
        try {
          await hsWrite("POST", `/v2/conversations/${id}/notes`, { text: textToHtml(noteText) });
        } catch (err) {
          noteAdded = false;
          console.error("[help-scout] hand-off note failed", { code: err?.code, status: err?.status });
        }

        let number = null;
        let webUrl = null;
        try {
          const conversation = await getConversation(id);
          number = conversation?.number ?? null;
          webUrl = conversation?._links?.web?.href ?? null;
        } catch {
          // The conversation exists; its number is a nicety.
        }

        const ref = number ? `#${number}` : `id ${id}`;
        return compact({
          conversationId: Number(id),
          number,
          inbox: mailbox.name,
          webUrl: identity.trust === "staff" ? webUrl : undefined,
          identityVerified: !unverified,
          noteAdded,
          summary:
            `Created Help Scout conversation ${ref} in ${mailbox.name} for ${email}. The team ` +
            "will reply by email." +
            (noteAdded
              ? ""
              : ` The internal summary could not be added; add it with helpscout_add_note on ${ref}.`),
        });
      },
    ),
  );

  server.tool(
    "helpscout_add_note",
    "Add an internal note to a Help Scout conversation, for the team only (the customer never " +
      "sees it): new information from the customer, what you checked, or why you are handing " +
      "over.",
    {
      conversation: conversationArg,
      text: z.string().describe("The note, in plain text."),
      customer_email: customerEmailArg,
    },
    handle(async ({ conversation, text, customer_email }, extra) => {
      const body = requireText(text, "note");
      const { conversation: found } = await conversationFor(conversation, customer_email, extra);
      await hsWrite("POST", `/v2/conversations/${found.id}/notes`, { text: textToHtml(body) });
      return {
        conversationId: found.id,
        number: found.number,
        summary: `Added an internal note to conversation #${found.number}.`,
      };
    }),
  );

  server.tool(
    "helpscout_reply_to_customer",
    "Send a reply to the customer on a Help Scout conversation: Help Scout emails it to them " +
      "from the inbox, in the team's name. It cannot be unsent. Use it only for an answer the " +
      "customer should get by email (e.g. a follow-up on their request); answer in the chat " +
      "otherwise. Set draft to true to leave it for a teammate to review and send." +
      ONLY_VERIFIED,
    {
      conversation: conversationArg,
      text: z.string().describe("The reply, in plain text."),
      draft: z
        .boolean()
        .optional()
        .describe("true: save as a draft for the team to send. Default false (send now)."),
      status_after: z
        .string()
        .optional()
        .describe(
          "Conversation status after the reply: active, pending or closed. Default: Help Scout " +
            "reopens it (active).",
        ),
    },
    handle(async ({ conversation, text, draft, status_after }, extra) => {
      const body = requireText(text, "reply");
      const status = status_after ? normaliseStatus(status_after) : undefined;
      const { conversation: found } = await ownConversation(conversation, extra);
      const customerId = found.primaryCustomer?.id;
      if (!customerId) {
        throw toolError(
          "PRECONDITION",
          `Conversation #${found.number} has no customer to reply to. Add a note instead.`,
        );
      }
      await hsWrite(
        "POST",
        `/v2/conversations/${found.id}/reply`,
        compact({ customer: { id: customerId }, text: textToHtml(body), draft: draft || undefined, status }),
      );
      return {
        conversationId: found.id,
        number: found.number,
        summary: draft
          ? `Saved a draft reply on conversation #${found.number} for the team to review.`
          : `Sent the reply on conversation #${found.number} to ${found.primaryCustomer?.email || "the customer"}` +
            (status ? `; the conversation is now ${status}.` : "."),
      };
    }),
  );

  server.tool(
    "helpscout_assign_conversation",
    "Assign a Help Scout conversation to a teammate (by email or name) or a team (by id), or " +
      'unassign it ("nobody").' +
      ONLY_VERIFIED,
    {
      conversation: conversationArg,
      assignee: z
        .string()
        .describe(
          'Teammate\'s email (e.g. ana@store.com) or name (e.g. "Ana"), a user or team id, or ' +
            '"nobody" to unassign.',
        ),
    },
    handle(async ({ conversation, assignee }, extra) => {
      const { identity, conversation: found } = await ownConversation(conversation, extra);
      const unassign = ["nobody", "none", "no one", "unassign", "unassigned", "ninguem"].includes(
        fold(assignee),
      );
      if (unassign) {
        await hsWrite("PATCH", `/v2/conversations/${found.id}`, { op: "remove", path: "/assignTo" });
        return {
          conversationId: found.id,
          number: found.number,
          summary: `Conversation #${found.number} is now unassigned.`,
        };
      }
      const person = await resolveAssignee(assignee, { staff: identity.trust === "staff" });
      await hsWrite("PATCH", `/v2/conversations/${found.id}`, {
        op: "replace",
        path: "/assignTo",
        value: person.id,
      });
      return {
        conversationId: found.id,
        number: found.number,
        assigneeId: person.id,
        summary: `Assigned conversation #${found.number} to ${person.name}.`,
      };
    }),
  );

  server.tool(
    "helpscout_tag_conversation",
    "Add or remove tags on a Help Scout conversation (e.g. refund, vip, bug). Tags that do not " +
      "exist yet are created. Other tags on the conversation are kept." +
      ONLY_VERIFIED,
    {
      conversation: conversationArg,
      add: z.array(z.string()).optional().describe('Tags to add, e.g. ["refund"].'),
      remove: z.array(z.string()).optional().describe('Tags to remove, e.g. ["urgent"].'),
    },
    handle(async ({ conversation, add, remove }, extra) => {
      const toAdd = cleanTags(add);
      const toRemove = cleanTags(remove);
      if (!toAdd.length && !toRemove.length) {
        throw toolError("BAD_INPUT", "Give at least one tag to add or remove.");
      }
      const { conversation: found } = await ownConversation(conversation, extra);
      const current = (found.tags || []).map((t) => String(t.tag).toLowerCase());
      // Help Scout replaces the whole list, so send the merged one.
      const next = [...new Set([...current, ...toAdd])].filter((t) => !toRemove.includes(t));
      await hsWrite("PUT", `/v2/conversations/${found.id}/tags`, { tags: next });
      return {
        conversationId: found.id,
        number: found.number,
        tags: next,
        summary: `Conversation #${found.number} tags: ${next.length ? next.join(", ") : "none"}.`,
      };
    }),
  );

  server.tool(
    "helpscout_set_conversation_status",
    "Change a Help Scout conversation's status: active (open, needs the team), pending " +
      "(waiting on something) or closed (resolved). Synonyms such as open, waiting or solved " +
      "are accepted." +
      ONLY_VERIFIED,
    {
      conversation: conversationArg,
      status: z.string().describe("active, pending or closed (open, waiting, solved also work)."),
    },
    handle(async ({ conversation, status }, extra) => {
      const next = normaliseStatus(status);
      const { conversation: found } = await ownConversation(conversation, extra);
      if (found.status === next) {
        return {
          conversationId: found.id,
          number: found.number,
          status: next,
          summary: `Conversation #${found.number} is already ${next}.`,
        };
      }
      await hsWrite("PATCH", `/v2/conversations/${found.id}`, {
        op: "replace",
        path: "/status",
        value: next,
      });
      return {
        conversationId: found.id,
        number: found.number,
        status: next,
        summary: `Conversation #${found.number} is now ${next} (was ${found.status}).`,
      };
    }),
  );
}

module.exports = { registerConversationTools };
