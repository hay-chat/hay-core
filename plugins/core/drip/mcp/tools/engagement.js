/**
 * Engagement tools: record what happened, stop or start email.
 *
 *   drip_record_event        GET /subscribers/:email, POST /events
 *   drip_unsubscribe         GET /subscribers/:email, POST /subscribers/:email/unsubscribe_all
 *   drip_list_sequences      GET /campaigns?status=active, GET /workflows?status=active
 *   drip_start_sequence      GET campaigns/workflows + subscriber, then
 *                            POST /campaigns/:id/subscribers or /workflows/:id/subscribers
 *
 * https://developer.drip.com/#events
 * https://developer.drip.com/#unsubscribe-from-all-mailings
 * https://developer.drip.com/#subscribe-someone-to-an-email-series-campaign
 * https://developer.drip.com/#start-someone-on-a-workflow
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, compact } = require("../lib/format");
const { ownEmail, consentEmail } = require("../lib/access");
const { fold, matchByName } = require("../lib/input");
const api = require("../lib/drip");

const DEFAULT_SUPPORT_EVENT = "Contacted support";

const emailArg = z.string().optional().describe("Customer's email, e.g. ana@example.com.");

/** Names the merchant allowed in the plugin settings (DRIP_ALLOWED_SEQUENCES), folded. */
function allowedNames(env = process.env) {
  return (env.DRIP_ALLOWED_SEQUENCES || "")
    .split(",")
    .map((s) => fold(s))
    .filter(Boolean);
}

const NONE_ALLOWED =
  "The merchant has not allowed the agent to start any Drip campaign or workflow (plugin " +
  "setting: Campaigns and workflows the agent may start). Tell the customer a team member will " +
  "follow up, or hand off.";

/** Active campaigns and workflows the merchant allowed, as `{ id, name, kind }`. */
async function allowedSequences(kind) {
  const allowed = allowedNames();
  if (!allowed.length) return { allowed, sequences: [] };
  const [campaigns, workflows] = await Promise.all([
    kind === "workflow" ? [] : api.listCampaigns("active"),
    kind === "campaign" ? [] : api.listWorkflows("active"),
  ]);
  const sequences = [
    ...campaigns.map((c) => ({ id: String(c.id), name: c.name, kind: "campaign" })),
    ...workflows.map((w) => ({ id: String(w.id), name: w.name, kind: "workflow" })),
  ].filter((s) => allowed.includes(fold(s.name)));
  return { allowed, sequences };
}

/** "campaign" | "workflow" | undefined from what the agent wrote. */
function parseKind(value) {
  const k = fold(value);
  if (!k) return undefined;
  if (/workflow|automation|flow/.test(k)) return "workflow";
  if (/campaign|series|sequence|course/.test(k)) return "campaign";
  return undefined;
}

function registerEngagementTools(server) {
  server.tool(
    "drip_record_event",
    "Record a custom event on the customer's Drip subscriber, e.g. that they contacted support " +
      `(default action "${DEFAULT_SUPPORT_EVENT}"), so the merchant's Drip workflows and segments ` +
      "can react. The subscriber must exist; for a new visitor use drip_capture_lead. Works only " +
      "for the verified customer of the conversation.",
    {
      email: emailArg,
      action: z
        .string()
        .optional()
        .describe(
          `Event name, e.g. "Contacted support" or "Asked about returns". Default: "${DEFAULT_SUPPORT_EVENT}".`,
        ),
      properties: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe(
          'Extra details saved on the event, e.g. { "topic": "late delivery", "order": "1042" }.',
        ),
    },
    handle(async (args, extra) => {
      const { email } = ownEmail(args, extra, {
        unverifiedHint: "Use drip_capture_lead to record a new visitor.",
      });
      const action = args.action?.trim() || DEFAULT_SUPPORT_EVENT;
      if (!(await api.getSubscriber(email))) {
        throw toolError(
          "NOT_FOUND",
          `No Drip subscriber with ${email}. Capture them with drip_capture_lead.`,
        );
      }
      await api.recordEvent({
        email,
        action,
        properties: compact({ source: "chat", ...(args.properties || {}) }),
      });
      return { recorded: true, action, summary: `Recorded "${action}" for ${email} in Drip.` };
    }),
  );

  server.tool(
    "drip_unsubscribe",
    "Unsubscribe the customer from all Drip mailings (email series campaigns, workflows and " +
      "broadcasts) when they ask to stop receiving marketing emails. Takes effect at once and " +
      "is not undone by any other tool. Works only for the verified customer of the conversation; " +
      "an unverified visitor can use the unsubscribe link at the bottom of any Drip email.",
    { email: emailArg },
    handle(async (args, extra) => {
      const { email } = ownEmail(args, extra, {
        unverifiedHint:
          "Tell them the unsubscribe link at the bottom of any of these emails works at once, or " +
          "hand the conversation to the team to confirm who they are.",
      });
      const subscriber = await api.getSubscriber(email);
      if (!subscriber) {
        throw toolError(
          "NOT_FOUND",
          `No Drip subscriber with ${email}, so Drip is not emailing that address. If they still ` +
            "get emails, ask which address receives them, or hand off to the team.",
        );
      }
      if (subscriber.status === "unsubscribed") {
        return {
          unsubscribed: true,
          alreadyUnsubscribed: true,
          summary: `${email} was already unsubscribed from all Drip mailings.`,
        };
      }
      const after = await api.unsubscribeAll(email);
      const confirmed = !after || after.status === "unsubscribed";
      return {
        unsubscribed: true,
        summary: confirmed
          ? `Unsubscribed ${email} from all Drip mailings. It takes effect now.`
          : `Asked Drip to unsubscribe ${email} from all mailings; Drip still shows status ` +
            `"${after.status}". Check with drip_find_subscriber in a minute.`,
      };
    }),
  );

  server.tool(
    "drip_list_sequences",
    "List the Drip email series campaigns and workflows the agent may start a customer on (the " +
      "active ones the merchant allowed in the plugin settings). Use before drip_start_sequence " +
      "when the customer asks what they can sign up for.",
    {},
    handle(async () => {
      const { allowed, sequences } = await allowedSequences();
      if (!allowed.length) return { sequences: [], summary: NONE_ALLOWED };
      return {
        sequences: sequences.map(({ name, kind }) => ({ name, kind })),
        summary: sequences.length
          ? `Available: ${sequences.map((s) => `${s.name} (${s.kind})`).join(", ")}.`
          : "None of the campaigns or workflows the merchant allowed is active in Drip right now.",
      };
    }),
  );

  server.tool(
    "drip_start_sequence",
    "Put the customer on a Drip email series campaign or start them on a Drip workflow, by name " +
      '(e.g. "Welcome series"), when they ask for it. Only active campaigns and workflows the ' +
      "merchant allowed are used (see drip_list_sequences). Refuses a customer who unsubscribed " +
      "from all mailings. A campaign with double opt-in sends its confirmation email first. Works " +
      "only for the verified customer of the conversation (not in the dashboard playground): it " +
      "is their own consent.",
    {
      email: emailArg,
      name: z.string().describe('Campaign or workflow name (or id), e.g. "Welcome series".'),
      kind: z
        .string()
        .optional()
        .describe('"campaign" (email series) or "workflow". Leave empty to search both.'),
    },
    handle(async (args, extra) => {
      const { email } = consentEmail(args, extra, {
        unverifiedHint: "Use drip_capture_lead to capture them as a lead instead.",
      });
      const kind = parseKind(args.kind);
      const { allowed, sequences } = await allowedSequences(kind);
      if (!allowed.length) throw toolError("PRECONDITION", NONE_ALLOWED);
      if (!sequences.length) {
        throw toolError(
          "PRECONDITION",
          "None of the campaigns or workflows the merchant allowed is active in Drip right now. " +
            "Tell the customer a team member will follow up.",
        );
      }
      const target = matchByName(sequences, args.name, {
        what:
          kind === "workflow"
            ? "workflow"
            : kind === "campaign"
              ? "campaign"
              : "campaign or workflow",
      });
      const subscriber = await api.getSubscriber(email);
      if (subscriber?.status === "unsubscribed") {
        throw toolError(
          "PRECONDITION",
          `${email} unsubscribed from all Drip mailings, so Drip will not send them "${target.name}". ` +
            "Nothing was changed. If they want emails again, they can sign up through the store's " +
            "signup form.",
        );
      }
      if (target.kind === "campaign") {
        await api.subscribeToCampaign(target.id, { email });
      } else {
        await api.startWorkflow(target.id, { email });
      }
      return {
        started: true,
        kind: target.kind,
        name: target.name,
        summary:
          target.kind === "campaign"
            ? `Subscribed ${email} to the "${target.name}" email series. Drip sends its emails on ` +
              "the campaign's schedule (a confirmation email first if it uses double opt-in)."
            : `Started ${email} on the "${target.name}" workflow in Drip.`,
      };
    }),
  );
}

module.exports = { registerEngagementTools, DEFAULT_SUPPORT_EVENT, parseKind, allowedNames };
