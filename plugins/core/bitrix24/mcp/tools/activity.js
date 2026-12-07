/**
 * Records for the team: a comment on the customer's timeline, and a follow-up
 * activity (a to-do with a deadline) the responsible employee is reminded of.
 *
 *  - crm.timeline.comment.add: https://apidocs.bitrix24.com/api-reference/crm/timeline/comments/crm-timeline-comment-add.html
 *  - crm.activity.todo.add:    https://apidocs.bitrix24.com/api-reference/crm/timeline/activities/todo/crm-activity-todo-add.html
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { bitrix } = require("../lib/client");
const { ok, fail } = require("../lib/format");
const { identityOf, annotationTarget, labelUnverified } = require("../lib/access");

/** Short label on a to-do a blind caller asked for (lib/access.js). */
const TODO_LABEL = "[Unverified chat input] ";

const TARGET_ARGS = {
  email: z.string().optional().describe("Customer's email, e.g. 'ana@example.com'."),
  phone: z.string().optional().describe("Customer's phone, e.g. '+55 11 98765-4321'."),
  deal_id: z
    .union([z.string(), z.number()])
    .optional()
    .describe("Put it on this deal instead of the customer's contact/lead."),
};

const pad = (n) => String(n).padStart(2, "0");
const DEFAULT_TIME = "10:00:00";

/**
 * Normalise a deadline to ISO 8601. Without an offset Bitrix24 reads it in
 * the webhook employee's time zone; a date alone gets 10:00. Empty means the
 * next day at 10:00.
 */
function normalizeDeadline(raw, now = new Date()) {
  const text = (raw ?? "").trim();
  if (!text) {
    const d = new Date(now.getTime() + 24 * 3600 * 1000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${DEFAULT_TIME}`;
  }
  let iso;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    iso = `${text}T${DEFAULT_TIME}`;
  } else {
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?(Z|[+-]\d{2}:?\d{2})?$/i.exec(text);
    if (!m) {
      throw toolError(
        "BAD_INPUT",
        `Could not read the deadline "${text}". Use a date like 2026-12-10 or 2026-12-10 14:30.`,
      );
    }
    iso = `${m[1]}T${m[2]}${m[3] || ":00"}${m[4] ? m[4].toUpperCase() : ""}`;
  }
  const parsed = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`);
  if (Number.isNaN(parsed)) {
    throw toolError("BAD_INPUT", `"${text}" is not a real date. Use a date like 2026-12-10.`);
  }
  // A day of slack covers time zones; anything earlier is in the past.
  if (parsed < now.getTime() - 24 * 3600 * 1000) {
    throw toolError("BAD_INPUT", `The deadline ${text} is in the past. Pick a future date.`);
  }
  return iso;
}

function registerActivityTools(server) {
  server.tool(
    "bitrix24_add_comment",
    "Add a comment to the customer's Bitrix24 timeline (their contact, else their open lead, " +
      "or a deal by deal_id) so the team sees what was said or agreed in the chat. From a " +
      "customer who is not verified, the comment is labelled as unverified chat input.",
    {
      ...TARGET_ARGS,
      comment: z
        .string()
        .describe("The comment, e.g. 'Customer asked to move the demo to next week.'"),
    },
    async (args, extra) => {
      try {
        const comment = args.comment?.trim();
        if (!comment) throw toolError("BAD_INPUT", "The comment is empty. Write what the team should know.");
        const target = await annotationTarget(identityOf(extra), args);
        const reply = await bitrix("crm.timeline.comment.add", {
          fields: {
            ENTITY_TYPE_ID: target.entityTypeId,
            ENTITY_ID: target.id,
            COMMENT: target.blind ? labelUnverified(comment) : comment,
          },
        });
        return ok({
          added: true,
          ...(target.visible ? { commentId: Number(reply.result), [`${target.kind}Id`]: target.id } : {}),
          summary: `Added the comment to ${target.label} in Bitrix24.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "bitrix24_schedule_follow_up",
    "Schedule a follow-up for the team in Bitrix24 (a to-do with a deadline on the customer's " +
      "contact, open lead, or a deal): e.g. 'Call back about the quote' tomorrow at 14:00. " +
      "The webhook's employee is responsible and gets a reminder.",
    {
      ...TARGET_ARGS,
      title: z.string().describe("What to do, e.g. 'Call Ana back about the quote'."),
      deadline: z
        .string()
        .optional()
        .describe(
          "When, e.g. '2026-12-10' or '2026-12-10 14:30' (portal time zone). Defaults to tomorrow 10:00.",
        ),
      details: z.string().optional().describe("Anything the team needs to know for it."),
    },
    async (args, extra) => {
      try {
        const title = args.title?.trim();
        if (!title) throw toolError("BAD_INPUT", "Say what the follow-up is, e.g. 'Call back about the quote'.");
        const deadline = normalizeDeadline(args.deadline);
        const target = await annotationTarget(identityOf(extra), args);
        const reply = await bitrix("crm.activity.todo.add", {
          ownerTypeId: target.entityTypeId,
          ownerId: target.id,
          deadline,
          title: target.blind ? TODO_LABEL + title : title,
          description: target.blind
            ? labelUnverified(args.details?.trim() || title)
            : args.details?.trim() || "",
          // Remind the responsible employee at the deadline and 15 minutes before.
          pingOffsets: [0, 15],
        });
        const when = deadline.replace("T", " ").slice(0, 16);
        return ok({
          scheduled: true,
          ...(target.visible ? { activityId: Number(reply.result?.id), [`${target.kind}Id`]: target.id } : {}),
          deadline,
          summary: `Scheduled "${title}" for ${when} on ${target.label} in Bitrix24.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

module.exports = { registerActivityTools, normalizeDeadline };
