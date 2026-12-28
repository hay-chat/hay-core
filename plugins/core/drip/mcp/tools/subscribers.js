/**
 * Subscriber tools: who is this customer, capture a lead, keep details and tags.
 *
 *   drip_find_subscriber  GET /subscribers/:email (+ campaign subscriptions, campaign names)
 *   drip_capture_lead     GET /subscribers/:email, POST /subscribers, POST /events
 *   drip_save_subscriber  GET /subscribers/:email, POST /subscribers
 *   drip_tag_subscriber   GET /subscribers/:email, POST /subscribers (tags / remove_tags)
 *
 * https://developer.drip.com/#subscribers
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, compact, shapeSubscriber } = require("../lib/format");
const { ownEmail, owns, isVerifiedOwner, callerIdentity } = require("../lib/access");
const { requireEmail, parseTags, normalizeEmail, fold } = require("../lib/input");
const api = require("../lib/drip");

const DEFAULT_LEAD_EVENT = "Lead captured in chat";

const emailArg = z.string().optional().describe("Customer's email, e.g. ana@example.com.");
const tagsArg = (what) =>
  z
    .union([z.array(z.string()), z.string()])
    .optional()
    .describe(`${what} One tag per item, or comma-separated, e.g. ["chat-lead", "vip"].`);
const customFieldsArg = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe(
    'Custom fields by name, e.g. { "shirt_size": "Medium" } or { "Shirt size": "Medium" }. Unknown ' +
      "fields are refused with the list of this account's custom fields.",
  );

/** Profile fields both lead capture and the subscriber update accept. */
const profileShape = {
  name: z
    .string()
    .optional()
    .describe("Full name; split into first and last name. E.g. Ana Souza."),
  first_name: z.string().optional().describe("First name, if given separately."),
  last_name: z.string().optional().describe("Last name, if given separately."),
  phone: z
    .string()
    .optional()
    .describe("Phone number as the customer gave it, e.g. +1 612 555 1212."),
  city: z.string().optional().describe("City."),
  state: z.string().optional().describe("State or region, e.g. CA."),
  zip: z.string().optional().describe("Postal code."),
  country: z.string().optional().describe("Country, e.g. US."),
  time_zone: z.string().optional().describe("Time zone in Olson format, e.g. America/New_York."),
};

const trimmed = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** Drip's field names from the tool's profile arguments. */
function profileOf(args) {
  let first = trimmed(args.first_name);
  let last = trimmed(args.last_name);
  const full = trimmed(args.name);
  if (full && !first && !last) {
    const parts = full.split(/\s+/);
    first = parts.shift();
    last = parts.join(" ") || undefined;
  }
  return compact({
    first_name: first,
    last_name: last,
    phone: trimmed(args.phone),
    city: trimmed(args.city),
    state: trimmed(args.state),
    zip: trimmed(args.zip),
    country: trimmed(args.country),
    time_zone: trimmed(args.time_zone),
  });
}

const notFound = (email, next) =>
  toolError("NOT_FOUND", `No Drip subscriber with ${email}. ${next}`);

/** Active campaign subscriptions, named. Empty if either read fails: names are a nicety. */
async function activeCampaigns(subscriberId) {
  const [subs, campaigns] = await Promise.allSettled([
    api.campaignSubscriptions(subscriberId),
    api.listCampaigns(),
  ]);
  if (subs.status !== "fulfilled") return [];
  const names = new Map(
    (campaigns.status === "fulfilled" ? campaigns.value : []).map((c) => [String(c.id), c.name]),
  );
  return subs.value
    .filter((s) => s.status === "active")
    .map((s) =>
      compact({
        campaign: names.get(String(s.campaign_id)) || `#${s.campaign_id}`,
        complete: s.is_complete,
      }),
    );
}

function registerSubscriberTools(server) {
  const leadEvent = () => (process.env.DRIP_LEAD_EVENT || "").trim() || DEFAULT_LEAD_EVENT;

  server.tool(
    "drip_find_subscriber",
    "Find the customer in Drip by email. Returns their subscriber status (active, or unsubscribed " +
      "from all mailings), whether email can be delivered, name, tags, the email series campaigns " +
      "they are on, and a summary; for staff also custom fields, lifetime value and lead score. " +
      "Works only for the verified customer of the conversation (their own record). " +
      "If nothing is found, capture them with drip_capture_lead.",
    { email: emailArg },
    handle(async (args, extra) => {
      const { email } = ownEmail(args, extra);
      const subscriber = await api.getSubscriber(email);
      if (!subscriber) {
        throw notFound(
          email,
          "Check the spelling with the customer, or capture them with drip_capture_lead.",
        );
      }
      const shaped = shapeSubscriber(subscriber, { staff: callerIdentity(extra).trust === "staff" });
      const campaigns = subscriber.id ? await activeCampaigns(subscriber.id) : [];
      const who = shaped.name ? `${shaped.name} (${shaped.email})` : shaped.email;
      const summary = [
        shaped.status === "unsubscribed"
          ? `${who} is unsubscribed from all Drip mailings.`
          : `${who} is an ${shaped.status || "active"} Drip subscriber.`,
        shaped.deliverable === false
          ? "Drip cannot deliver email to this address (it bounced)."
          : "",
        shaped.tags?.length ? `Tags: ${shaped.tags.join(", ")}.` : "No tags.",
        shaped.lifetimeValue !== undefined
          ? `Lifetime value: ${shaped.lifetimeValue.toFixed(2)}.`
          : "",
        campaigns.length ? `On campaigns: ${campaigns.map((c) => c.campaign).join(", ")}.` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return compact({ subscriber: shaped, campaigns, summary });
    }),
  );

  server.tool(
    "drip_capture_lead",
    "Capture a lead from the chat in Drip: creates the subscriber with what the visitor told you " +
      "(name, phone, location, tags, custom fields) and records the lead event that the merchant's " +
      "Drip workflows listen for. Works for visitors who are not verified. If the email already " +
      "belongs to a subscriber, only the verified customer's own details are updated; for anyone " +
      "else only the lead event is recorded. Never resubscribes someone who unsubscribed. Set " +
      "consent_to_marketing only when the visitor explicitly said yes (true) or no (false) to " +
      "marketing emails; a yes is only recorded for the verified customer's own email.",
    {
      email: z.string().describe("Visitor's email, e.g. ana@example.com."),
      ...profileShape,
      tags: tagsArg("Tags to add to a new subscriber."),
      custom_fields: customFieldsArg,
      consent_to_marketing: z
        .boolean()
        .optional()
        .describe(
          "True only if the visitor explicitly agreed to marketing emails; false if they declined.",
        ),
      details: z
        .string()
        .optional()
        .describe(
          "What the visitor was interested in, saved on the lead event, e.g. 'Asked about the summer sale'.",
        ),
    },
    handle(async (args, extra) => {
      const identity = callerIdentity(extra);
      const email = requireEmail(args.email);
      const customFields = await api.resolveCustomFields(args.custom_fields);
      const existing = await api.getSubscriber(email);
      // An existing subscriber is changed only by staff or its verified owner.
      if (!existing || owns(identity, existing)) {
        const tags = parseTags(args.tags);
        // Consent is the customer's own word: granted only for the verified
        // customer with this email. A decline is always kept.
        const consent =
          args.consent_to_marketing === false ||
          (args.consent_to_marketing === true && isVerifiedOwner(identity, email))
            ? {
                eu_consent: args.consent_to_marketing ? "granted" : "denied",
                eu_consent_message: args.consent_to_marketing
                  ? "Agreed in the support chat to receive marketing emails."
                  : "Declined in the support chat to receive marketing emails.",
              }
            : {};
        await api.upsertSubscriber(
          compact({ email, ...profileOf(args), tags, custom_fields: customFields, ...consent }),
        );
      }
      const action = leadEvent();
      await api.recordEvent({
        email,
        action,
        properties: compact({ source: "chat", details: trimmed(args.details) }),
      });
      // Same answer whether or not the email was already known: nothing about an
      // existing subscriber leaks to a visitor.
      return {
        captured: true,
        email,
        event: action,
        summary: `Captured ${email} as a lead in Drip and recorded the "${action}" event.`,
      };
    }),
  );

  server.tool(
    "drip_save_subscriber",
    "Update the customer's details on their Drip subscriber: name, phone, city, state, postal " +
      "code, country, time zone, custom fields, or a new email address (team members only). " +
      "Never changes tags " +
      "(drip_tag_subscriber) or their subscription status. The subscriber must exist; capture a " +
      "new one with drip_capture_lead. Works only for the verified customer of the conversation.",
    {
      email: emailArg,
      ...profileShape,
      custom_fields: customFieldsArg,
      new_email: z.string().optional().describe("The customer's new email address. Team members only."),
    },
    handle(async (args, extra) => {
      const { email, identity } = ownEmail(args, extra, {
        unverifiedHint: "Use drip_capture_lead to save what a new visitor told you.",
      });
      const newEmail = args.new_email ? normalizeEmail(args.new_email) : undefined;
      if (args.new_email && !newEmail) {
        throw toolError(
          "BAD_INPUT",
          `"${args.new_email}" is not a valid email. Ask the customer to check it.`,
        );
      }
      // The subscription and its consent move with the address, and nobody has
      // verified that the customer owns the new one.
      if (args.new_email && identity.trust !== "staff") {
        throw toolError(
          "PRECONDITION",
          "NOT DONE. A new email address has to be confirmed by its owner, so it cannot be " +
            "changed from chat. Hand the conversation to the team.",
        );
      }
      const customFields = await api.resolveCustomFields(args.custom_fields);
      const changes = compact({
        ...profileOf(args),
        custom_fields: customFields,
        new_email: newEmail && newEmail !== email ? newEmail : undefined,
      });
      if (!Object.keys(changes).length) {
        throw toolError("BAD_INPUT", "Nothing to save: give at least one detail to change.");
      }
      if (!(await api.getSubscriber(email))) {
        throw notFound(email, "Capture them first with drip_capture_lead.");
      }
      const saved = await api.upsertSubscriber({ email, ...changes });
      const changed = [
        ...Object.keys(changes).filter((k) => k !== "custom_fields"),
        ...Object.keys(customFields),
      ];
      return compact({
        saved: true,
        email: changes.new_email || saved?.email || email,
        changed,
        summary: `Saved ${changed.join(", ")} for ${email} in Drip.`,
      });
    }),
  );

  server.tool(
    "drip_tag_subscriber",
    "Add and/or remove tags on the customer's Drip subscriber (tags drive Drip segments and " +
      "workflows). The subscriber must exist; capture a new one with drip_capture_lead (it " +
      "accepts tags). Works only for the verified customer of the conversation. Returns the tags " +
      "after the change.",
    {
      email: emailArg,
      add: tagsArg("Tags to add."),
      remove: tagsArg("Tags to remove."),
    },
    handle(async (args, extra) => {
      const { email } = ownEmail(args, extra, {
        unverifiedHint: "Use drip_capture_lead with tags to tag a new lead.",
      });
      const add = parseTags(args.add);
      const remove = parseTags(args.remove);
      if (!add.length && !remove.length)
        throw toolError("BAD_INPUT", "Give at least one tag to add or remove.");
      const existing = await api.getSubscriber(email);
      if (!existing)
        throw notFound(email, "Capture them first with drip_capture_lead (it accepts tags).");
      const saved = await api.upsertSubscriber(compact({ email, tags: add, remove_tags: remove }));
      const dropped = new Set(remove.map(fold));
      const expected = [...(existing.tags || []), ...add].filter(
        (t, i, all) => !dropped.has(fold(t)) && all.findIndex((o) => fold(o) === fold(t)) === i,
      );
      const tags = Array.isArray(saved?.tags) ? saved.tags : expected;
      return {
        tags,
        summary:
          [add.length && `Added ${add.join(", ")}`, remove.length && `Removed ${remove.join(", ")}`]
            .filter(Boolean)
            .join(". ") + `. Tags now: ${tags.join(", ") || "none"}.`,
      };
    }),
  );
}

module.exports = { registerSubscriberTools, DEFAULT_LEAD_EVENT };
