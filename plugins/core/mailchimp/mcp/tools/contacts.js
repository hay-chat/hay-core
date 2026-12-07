/**
 * The contact steps of a newsletter / email-preferences playbook:
 *
 *   mailchimp_get_subscriber       "am I subscribed? which lists? what tags?"
 *   mailchimp_subscribe_contact    "sign me up" / "update my name on the list"
 *   mailchimp_unsubscribe_contact  "stop sending me emails"
 *   mailchimp_update_tags          tag the customer (e.g. "vip", "asked-about-returns")
 *   mailchimp_get_contact_activity "did you send me the email? did I open it?"
 *
 * Endpoints (each tool serialises the ones it needs):
 *   GET   /lists/{id}/members/{hash}                 member
 *   PUT   /lists/{id}/members/{hash}                 add a new contact (status_if_new)
 *   PATCH /lists/{id}/members/{hash}                 change fields or unsubscribe
 *   POST  /lists/{id}/members/{hash}/tags            add / remove tags (204)
 *   GET   /lists/{id}/members/{hash}/activity-feed   recent activity
 *
 * Rules enforced here, not in the prompt:
 *  - Nobody who unsubscribed (or whose address bounced) is put back on a list:
 *    the tool returns the audience's hosted signup form so they opt in again themselves.
 *  - New contacts get `pending` (Mailchimp emails a confirmation) when the
 *    audience uses double opt-in, `subscribed` otherwise. An archived contact
 *    always gets `pending`: their earlier consent is unknown.
 *  - Reading, unsubscribing and tagging act only for the verified customer (lib/access.js).
 *
 * @see https://mailchimp.com/developer/marketing/api/lists/members/
 * @see https://mailchimp.com/developer/marketing/api/lists/members/list-member-activity-feed/
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { mcApi } = require("../lib/client");
const {
  handle,
  norm,
  cleanEmail,
  cleanTags,
  subscriberHash,
  shapeMember,
  shapeActivity,
  STATUS_MEANING,
} = require("../lib/format");
const {
  resolveAudience,
  audiencesToSearch,
  getMember,
  findMemberships,
  getMergeFields,
} = require("../lib/mailchimp");
const {
  contactEmailFor,
  mayChangeContact,
  isVerifiedOwner,
  isStaff,
  verifiedEmailOrNull,
} = require("../lib/access");

const emailArg = z
  .string()
  .optional()
  .describe(
    "Customer's email, e.g. ana@example.com. Leave empty to use the verified customer's own email.",
  );
const audienceArg = z
  .string()
  .optional()
  .describe(
    "Audience (mailing list) name or id, e.g. 'Newsletter'. Partial names work. Leave empty for " +
      "the default audience, the only one, or (for reads) every audience.",
  );

/** Problem titles Mailchimp uses when an address may not be (re)subscribed through the API. */
const COMPLIANCE_TITLES = ["member in compliance state", "forgotten email not subscribed"];
const isComplianceRefusal = (err) =>
  err?.status === 400 && COMPLIANCE_TITLES.includes(String(err.title || "").toLowerCase());

const signupUrlOf = (audience) =>
  audience.subscribe_url_short || audience.subscribe_url_long || null;

function signupFormAnswer(email, audience, reason) {
  const url = signupUrlOf(audience);
  return {
    status: "SIGNUP_FORM",
    email,
    audience: audience.name,
    signupFormUrl: url,
    summary:
      `${reason} Mailchimp does not allow adding them back through the API: to get ` +
      `${audience.name} emails again they need to sign up themselves` +
      (url ? ` with the signup form: ${url}` : " with the audience's signup form") +
      ".",
  };
}

// ─────────────────────────── merge fields ───────────────────────────

/** Convenience args → the default merge tags Mailchimp creates on every audience. */
const NAMED_ARGS = { firstName: "FNAME", lastName: "LNAME", phone: "PHONE" };

/**
 * The `merge_fields` body for these args, matched against the audience's own
 * fields by tag or by name ("First Name", "fname", "Birthday"). Returns
 * `{ values, skipped }`; a field the audience does not have is refused with the
 * list of fields it does have.
 */
function buildMergeFields(defs, args) {
  const values = {};
  const skipped = [];
  const byKey = new Map();
  for (const def of defs) {
    byKey.set(norm(def.tag), def);
    byKey.set(norm(def.name), def);
  }
  for (const [arg, tag] of Object.entries(NAMED_ARGS)) {
    const value = typeof args[arg] === "string" ? args[arg].trim() : "";
    if (!value) continue;
    if (byKey.has(norm(tag))) values[byKey.get(norm(tag)).tag] = value;
    else skipped.push(arg);
  }
  const unknown = [];
  for (const [key, raw] of Object.entries(args.fields || {})) {
    const value = String(raw ?? "").trim();
    if (!value) continue;
    const def = byKey.get(norm(key));
    if (def) values[def.tag] = value;
    else unknown.push(key);
  }
  if (unknown.length) {
    throw toolError(
      "BAD_INPUT",
      `This audience has no field called ${unknown.map((k) => `"${k}"`).join(", ")}. Its fields are: ` +
        `${defs.map((d) => `${d.name} (${d.tag})`).join(", ")}.`,
      {
        details: {
          fields: defs.map((d) => ({ tag: d.tag, name: d.name, required: Boolean(d.required) })),
        },
      },
    );
  }
  return { values, skipped };
}

const hasFieldArgs = (args) =>
  Object.keys(NAMED_ARGS).some((a) => typeof args[a] === "string" && args[a].trim()) ||
  Object.values(args.fields || {}).some((v) => String(v ?? "").trim());

// ─────────────────────── which audience a contact is on ───────────────────────

/**
 * The one audience a contact change applies to, with the member on it: the
 * audience asked for, else the only one the contact is on (the default
 * audience wins a tie). Throws NOT_FOUND / BAD_INPUT otherwise.
 */
async function membershipFor(email, asked) {
  if (asked && String(asked).trim()) {
    const audience = await resolveAudience(asked);
    const member = await getMember(audience.id, email);
    if (!member) {
      throw toolError("NOT_FOUND", `${email} is not on the ${audience.name} audience.`, {
        details: { audience: audience.name },
      });
    }
    return { audience, member };
  }
  const found = await findMemberships(email, await audiencesToSearch());
  if (!found.length) {
    throw toolError(
      "NOT_FOUND",
      `${email} is not on any Mailchimp audience. Check the spelling with the customer, or sign ` +
        "them up with mailchimp_subscribe_contact.",
    );
  }
  if (found.length === 1) return found[0];
  const preferred = (process.env.MAILCHIMP_DEFAULT_AUDIENCE || "").trim();
  if (preferred) {
    const match = found.find(
      (f) => f.audience.id === preferred || norm(f.audience.name) === norm(preferred),
    );
    if (match) return match;
  }
  throw toolError(
    "BAD_INPUT",
    `${email} is on ${found.length} audiences: ${found.map((f) => f.audience.name).join(", ")}. ` +
      "Ask which one, then pass it as audience.",
    { details: { audiences: found.map((f) => ({ id: f.audience.id, name: f.audience.name })) } },
  );
}

// ─────────────────────────────── activity ───────────────────────────────

/** Words a customer or agent might use → Mailchimp activity_filters values. */
const ACTIVITY_SYNONYMS = {
  open: "open",
  opens: "open",
  opened: "open",
  click: "click",
  clicks: "click",
  clicked: "click",
  bounce: "bounce",
  bounces: "bounce",
  bounced: "bounce",
  unsub: "unsub",
  unsubscribe: "unsub",
  unsubscribes: "unsub",
  unsubscribed: "unsub",
  sent: "sent",
  send: "sent",
  email: "sent",
  emails: "sent",
  signup: "signup",
  signups: "signup",
  subscribe: "signup",
  note: "note",
  notes: "note",
  order: "order",
  orders: "order",
};

function activityFilters(types) {
  const out = new Set();
  for (const t of types || []) {
    const key = norm(t).replace(/\s+/g, "");
    if (ACTIVITY_SYNONYMS[key]) out.add(ACTIVITY_SYNONYMS[key]);
  }
  return [...out];
}

// ─────────────────────────────── tools ───────────────────────────────

function registerContactTools(server) {
  server.tool(
    "mailchimp_get_subscriber",
    "Look up the verified customer's Mailchimp contact by email: on which audiences they are, " +
      "their status on each (subscribed, pending confirmation, unsubscribed, bounced, archived), " +
      "tags and contact fields (name, phone, birthday…). Searches every audience unless one is " +
      "given. Works only for the verified customer of the conversation (their own contact).",
    { email: emailArg, audience: audienceArg },
    handle(async (args, extra) => {
      const { email } = contactEmailFor(extra, args.email);
      const found = await findMemberships(email, await audiencesToSearch(args.audience));
      if (!found.length) {
        throw toolError(
          "NOT_FOUND",
          `${email} is not on ${args.audience ? "that" : "any"} Mailchimp audience. Check the spelling ` +
            "with the customer, or sign them up with mailchimp_subscribe_contact.",
        );
      }
      const staff = isStaff(extra);
      const contacts = found.map(({ audience, member }) => shapeMember(member, audience, { staff }));
      return {
        email,
        contacts,
        summary: contacts
          .map(
            (c) =>
              `${c.audience}: ${c.statusMeaning || c.status}` +
              (c.tags?.length ? `; tags ${c.tags.join(", ")}` : ""),
          )
          .join(". ")
          .concat("."),
      };
    }),
  );

  server.tool(
    "mailchimp_subscribe_contact",
    "Sign the customer up to a Mailchimp audience, or update their name and contact fields if " +
      "they are already on it. When the audience uses double opt-in, Mailchimp emails a " +
      "confirmation link and the contact stays pending until they click it. Never re-subscribes " +
      "someone who unsubscribed or whose address bounced: returns the audience's signup form " +
      "link for them to use instead (status SIGNUP_FORM). Only the verified customer's own " +
      "existing contact is changed. For any other address Mailchimp emails a confirmation link " +
      "first (status CONFIRMATION_REQUESTED or PENDING_CONFIRMATION).",
    {
      email: emailArg,
      audience: audienceArg,
      firstName: z.string().optional().describe("First name, e.g. Ana (FNAME)."),
      lastName: z.string().optional().describe("Last name, e.g. Silva (LNAME)."),
      phone: z.string().optional().describe("Phone number, e.g. +351 912 345 678 (PHONE)."),
      fields: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          'Other audience fields by name or merge tag, e.g. { "Birthday": "03/14", "COMPANY": "Acme" }.',
        ),
    },
    handle(async (args, extra) => {
      const asked = args.email && String(args.email).trim();
      const email = asked ? cleanEmail(asked) : verifiedEmailOrNull(extra);
      if (!email) {
        throw toolError("BAD_INPUT", "Ask the customer for the email address to subscribe.", {
          details: { field: "email" },
        });
      }
      const audience = await resolveAudience(args.audience);
      const [member, defs] = await Promise.all([
        getMember(audience.id, email),
        hasFieldArgs(args) ? getMergeFields(audience.id) : [],
      ]);
      const { values, skipped } = buildMergeFields(defs, args);
      const path = `/lists/${audience.id}/members/${subscriberHash(email)}`;
      const extraNote = skipped.length
        ? ` (${audience.name} has no field for ${skipped.join(", ")}, so it was not saved.)`
        : "";

      if (!mayChangeContact(extra, email)) {
        // Not staff and not the address's verified owner: a new address is added
        // as pending (Mailchimp asks its owner to confirm), an existing contact is
        // left alone, and the answer is the same either way.
        if (!member) {
          try {
            await mcApi("PUT", path, {
              body: {
                email_address: email,
                status_if_new: "pending",
                ...(Object.keys(values).length ? { merge_fields: values } : {}),
              },
            });
          } catch (err) {
            if (!isComplianceRefusal(err)) throw err;
          }
        }
        const url = signupUrlOf(audience);
        return {
          status: "CONFIRMATION_REQUESTED",
          email,
          audience: audience.name,
          signupFormUrl: url,
          summary:
            `Asked Mailchimp to sign up ${email} to ${audience.name}. If the address is not on it ` +
            "yet, Mailchimp emails it a confirmation link and it is subscribed only once its owner " +
            "clicks it (ask them to check spam); otherwise nothing was changed. The owner can " +
            "manage their subscription with the link at the bottom of any Mailchimp email" +
            (url ? ` or the signup form ${url}` : "") +
            ".",
        };
      }

      if (member?.status === "unsubscribed") {
        return signupFormAnswer(
          email,
          audience,
          `${email} unsubscribed from ${audience.name} earlier.`,
        );
      }
      if (member?.status === "cleaned") {
        return signupFormAnswer(
          email,
          audience,
          `Emails to ${email} bounced, so Mailchimp removed it from ${audience.name}. Ask whether the ` +
            "address is right, or offer to use another one.",
        );
      }

      if (member && (member.status === "subscribed" || member.status === "pending")) {
        if (Object.keys(values).length) {
          await mcApi("PATCH", path, { body: { merge_fields: values } });
        }
        const updated = Object.keys(values).length ? " Their details were updated." : "";
        return {
          status: member.status === "subscribed" ? "ALREADY_SUBSCRIBED" : "PENDING_CONFIRMATION",
          email,
          audience: audience.name,
          ...(Object.keys(values).length ? { updatedFields: Object.keys(values) } : {}),
          summary:
            (member.status === "subscribed"
              ? `${email} is already subscribed to ${audience.name}.`
              : `${email} signed up to ${audience.name} but has not confirmed yet: ask them to ` +
                "click the link in Mailchimp's confirmation email (check spam).") +
            updated +
            extraNote,
        };
      }

      // New contact, or one on the audience without a marketing subscription
      // (transactional) or archived. Only the address's verified owner can opt in
      // without confirming: staff typing an address is not the owner's consent.
      const confirm =
        Boolean(audience.double_optin) ||
        member?.status === "archived" ||
        !isVerifiedOwner(extra, email);
      const status = confirm ? "pending" : "subscribed";
      const body = {
        email_address: email,
        ...(member ? { status } : { status_if_new: status }),
        ...(Object.keys(values).length ? { merge_fields: values } : {}),
      };
      try {
        await mcApi("PUT", path, { body });
      } catch (err) {
        if (isComplianceRefusal(err)) {
          return signupFormAnswer(
            email,
            audience,
            `Mailchimp will not add ${email} to ${audience.name} (it unsubscribed or was deleted earlier).`,
          );
        }
        throw err;
      }
      return {
        status: confirm ? "PENDING_CONFIRMATION" : "SUBSCRIBED",
        email,
        audience: audience.name,
        summary:
          (confirm
            ? `Done. Mailchimp is emailing ${email} a confirmation link for ${audience.name}; ` +
              "they are subscribed once they click it (ask them to check spam)."
            : `Subscribed ${email} to ${audience.name}.`) + extraNote,
      };
    }),
  );

  server.tool(
    "mailchimp_unsubscribe_contact",
    "Unsubscribe the verified customer from Mailchimp marketing emails: from one audience if " +
      "given, otherwise from every audience they are subscribed to. Mailchimp does not let them " +
      "be re-added through the API afterwards (they can sign up again with the signup form). " +
      "Works only for the verified customer of the conversation.",
    { email: emailArg, audience: audienceArg },
    handle(async (args, extra) => {
      const { email } = contactEmailFor(extra, args.email);
      const found = await findMemberships(email, await audiencesToSearch(args.audience));
      if (!found.length) {
        throw toolError(
          "NOT_FOUND",
          `${email} is not on ${args.audience ? "that" : "any"} Mailchimp audience, so there is nothing ` +
            "to unsubscribe from. Check the address the emails arrive at.",
        );
      }
      const active = found.filter(
        (f) => f.member.status === "subscribed" || f.member.status === "pending",
      );
      if (!active.length) {
        return {
          status: "NOT_SUBSCRIBED",
          email,
          contacts: found.map(({ audience, member }) =>
            shapeMember(member, audience, { staff: isStaff(extra) }),
          ),
          summary:
            `${email} is not subscribed to marketing emails: ` +
            found
              .map(
                (f) => `${f.audience.name} ${STATUS_MEANING[f.member.status] || f.member.status}`,
              )
              .join("; ") +
            ".",
        };
      }
      const done = [];
      const failed = [];
      for (const { audience } of active) {
        try {
          await mcApi("PATCH", `/lists/${audience.id}/members/${subscriberHash(email)}`, {
            body: { status: "unsubscribed" },
          });
          done.push(audience.name);
        } catch (err) {
          if (!done.length && active.length === 1) throw err;
          failed.push({ audience: audience.name, error: err?.message || String(err) });
        }
      }
      if (!done.length) {
        throw toolError(
          "PROVIDER_REFUSED",
          `Could not unsubscribe ${email}: ${failed.map((f) => `${f.audience}: ${f.error}`).join("; ")}`,
          { details: { failed } },
        );
      }
      return {
        status: failed.length ? "PARTLY_UNSUBSCRIBED" : "UNSUBSCRIBED",
        email,
        unsubscribedFrom: done,
        ...(failed.length ? { failed } : {}),
        summary:
          `Unsubscribed ${email} from ${done.join(", ")}.` +
          (failed.length
            ? ` Could not unsubscribe from ${failed.map((f) => f.audience).join(", ")}; hand that part to the team.`
            : " Emails already scheduled may still arrive for a short while."),
      };
    }),
  );

  server.tool(
    "mailchimp_update_tags",
    "Add or remove tags on the verified customer's Mailchimp contact, e.g. add 'vip' or remove " +
      "'cart-abandoned'. A tag that does not exist yet is created. Tags can start Mailchimp " +
      "automations set up by the merchant. Works only for the verified customer's own contact.",
    {
      email: emailArg,
      audience: audienceArg,
      add: z.array(z.string()).optional().describe("Tags to add, e.g. ['vip', 'wholesale']."),
      remove: z.array(z.string()).optional().describe("Tags to remove, e.g. ['cart-abandoned']."),
    },
    handle(async (args, extra) => {
      const add = cleanTags(args.add);
      const removeAsked = cleanTags(args.remove);
      if (!add.length && !removeAsked.length) {
        throw toolError("BAD_INPUT", "Say which tags to add or remove.", {
          details: { field: "add" },
        });
      }
      const { email } = contactEmailFor(extra, args.email);
      const { audience, member } = await membershipFor(email, args.audience);
      const current = (member.tags || []).map((t) => t.name).filter(Boolean);
      const lower = new Map(current.map((name) => [name.toLowerCase(), name]));
      // Remove by the contact's own spelling of the tag; Mailchimp tag names are exact.
      const remove = [];
      const notTagged = [];
      for (const name of removeAsked) {
        const own = lower.get(name.toLowerCase());
        if (own) remove.push(own);
        else if ((member.tags_count || 0) > current.length) remove.push(name);
        else notTagged.push(name);
      }
      const toAdd = add.filter((name) => !lower.has(name.toLowerCase()));
      const already = add.filter((name) => lower.has(name.toLowerCase()));
      const tags = [
        ...toAdd.map((name) => ({ name, status: "active" })),
        ...remove.map((name) => ({ name, status: "inactive" })),
      ];
      if (tags.length) {
        await mcApi("POST", `/lists/${audience.id}/members/${subscriberHash(email)}/tags`, {
          body: { tags, is_syncing: false },
        });
      }
      const parts = [];
      if (toAdd.length) parts.push(`added ${toAdd.join(", ")}`);
      if (remove.length) parts.push(`removed ${remove.join(", ")}`);
      if (already.length) parts.push(`already had ${already.join(", ")}`);
      if (notTagged.length) parts.push(`did not have ${notTagged.join(", ")}`);
      return {
        status: tags.length ? "UPDATED" : "UNCHANGED",
        email,
        audience: audience.name,
        added: toAdd,
        removed: remove,
        summary: `${email} on ${audience.name}: ${parts.join("; ")}.`,
      };
    }),
  );

  server.tool(
    "mailchimp_get_contact_activity",
    "Recent email activity of the verified customer's Mailchimp contact, newest first: campaigns " +
      "sent to them, opens, clicks, bounces, unsubscribes, signups. Use it for 'did you send me " +
      "the email?' or 'why am I not getting your emails?'. Works only for the verified customer.",
    {
      email: emailArg,
      audience: audienceArg,
      types: z
        .array(z.string())
        .optional()
        .describe(
          "Only these kinds, e.g. ['sent', 'open', 'click', 'bounce', 'unsubscribe']. Empty: all.",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(25)
        .optional()
        .describe("How many events, 1–25 (default 10)."),
    },
    handle(async (args, extra) => {
      const { email } = contactEmailFor(extra, args.email);
      const { audience, member } = await membershipFor(email, args.audience);
      const limit = args.limit || 10;
      const staff = isStaff(extra);
      // Notes are the team's internal notes on the contact: never shown to the customer.
      const asked = activityFilters(args.types);
      const filters = staff ? asked : asked.filter((f) => f !== "note");
      if (asked.length && !filters.length) {
        return {
          email,
          audience: audience.name,
          status: member.status,
          activity: [],
          summary: `No matching activity for ${email} on ${audience.name}.`,
        };
      }
      const res = await mcApi(
        "GET",
        `/lists/${audience.id}/members/${subscriberHash(email)}/activity-feed`,
        {
          query: {
            count: limit,
            activity_filters: filters.length ? filters : undefined,
            exclude_fields: "_links",
          },
        },
      );
      const activity = (res?.activity || [])
        .filter((item) => staff || item.activity_type !== "note")
        .map((item) => shapeActivity(item, { staff }));
      const last = activity[0];
      return {
        email,
        audience: audience.name,
        status: member.status,
        activity,
        summary: activity.length
          ? `${activity.length} recent event${activity.length === 1 ? "" : "s"} for ${email} on ${audience.name}` +
            ` (${STATUS_MEANING[member.status] || member.status}); latest: ${last.type}` +
            (last.campaign ? ` of "${last.campaign}"` : "") +
            (last.at ? ` on ${last.at.slice(0, 10)}` : "") +
            "."
          : `No ${filters.length ? "matching " : ""}activity for ${email} on ${audience.name} yet ` +
            `(${STATUS_MEANING[member.status] || member.status}).`,
      };
    }),
  );
}

module.exports = { registerContactTools, buildMergeFields, activityFilters };
