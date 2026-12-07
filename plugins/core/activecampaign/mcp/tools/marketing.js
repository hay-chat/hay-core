/**
 * Marketing tools: tags, list subscriptions (consent) and custom events.
 *
 * Endpoints:
 *   POST   /contactTags               https://developers.activecampaign.com/reference/create-contact-tag
 *   DELETE /contactTags/{id}          (same page: remove by the association id)
 *   GET    /contacts/{id}/contactTags https://developers.activecampaign.com/reference/retrieve-contact-tags
 *   POST   /contactLists              https://developers.activecampaign.com/reference/update-list-status-for-contact
 *          status 1 = subscribe, 2 = unsubscribe
 *   POST   https://trackcmp.net/event (form data: actid, key, event, eventdata, visit)
 *          https://developers.activecampaign.com/reference/contact-event-tracking-api-guide
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { acApi, ActiveCampaignApiError, networkFailure } = require("../lib/client");
const { handle, text } = require("../lib/format");
const { contactEmailFor, consentEmailFor } = require("../lib/identity");
const ac = require("../lib/activecampaign");

const EVENT_URL = "https://trackcmp.net/event";

const EMAIL_ARG = z
  .string()
  .optional()
  .describe(
    "The customer's email, e.g. ana@example.com. Optional for a verified customer (their own " +
      "email is used); required in the dashboard playground.",
  );

/** The contact's list memberships keyed by list id. */
async function memberships(contactId) {
  const detail = await acApi("GET", `/contacts/${encodeURIComponent(contactId)}`);
  const map = new Map();
  for (const cl of detail?.contactLists ?? []) map.set(String(cl.list), Number(cl.status));
  return map;
}

async function addTag({ email, tag }, extra) {
  const address = contactEmailFor(extra, email);
  const name = text(tag);
  if (!name)
    throw toolError("BAD_INPUT", "Which tag? Pass its name as it appears in ActiveCampaign.");
  const contact = await ac.requireContact(address);
  const found = await ac.resolveTag(name);
  const res = await acApi("POST", "/contactTags", {
    body: { contactTag: { contact: String(contact.id), tag: String(found.id) } },
  });
  return {
    tag: found.tag,
    contactTagId: res?.contactTag?.id ? String(res.contactTag.id) : null,
    summary: `Tagged ${address} with "${found.tag}" in ActiveCampaign.`,
    next: "Tags can start ActiveCampaign automations (emails, follow-ups) set up by your team.",
  };
}

async function removeTag({ email, tag }, extra) {
  const address = contactEmailFor(extra, email);
  const name = text(tag);
  if (!name)
    throw toolError("BAD_INPUT", "Which tag? Pass its name as it appears in ActiveCampaign.");
  const contact = await ac.requireContact(address);
  const found = await ac.resolveTag(name);
  const links = await acApi("GET", `/contacts/${encodeURIComponent(contact.id)}/contactTags`);
  const link = (links?.contactTags ?? []).find((ct) => String(ct.tag) === String(found.id));
  if (!link) {
    return {
      tag: found.tag,
      removed: false,
      summary: `${address} did not have the tag "${found.tag}"; nothing to remove.`,
    };
  }
  await acApi("DELETE", `/contactTags/${encodeURIComponent(link.id)}`);
  return {
    tag: found.tag,
    removed: true,
    summary: `Removed the tag "${found.tag}" from ${address} in ActiveCampaign.`,
  };
}

async function subscribe({ email, list }, extra) {
  const address = consentEmailFor(extra, email);
  const name = text(list);
  if (!name) throw toolError("BAD_INPUT", "Which list? Pass its name, e.g. Newsletter.");
  const target = await ac.resolveList(name);
  const { contact, created } = await ac.ensureContact(address);
  if (!created) {
    const current = (await memberships(contact.id)).get(String(target.id));
    if (current === 1) {
      return {
        list: target.name,
        alreadySubscribed: true,
        summary: `${address} is already subscribed to ${target.name}.`,
      };
    }
  }
  try {
    await acApi("POST", "/contactLists", {
      body: { contactList: { list: Number(target.id), contact: Number(contact.id), status: 1 } },
    });
  } catch (err) {
    // ActiveCampaign refuses to resubscribe someone who unsubscribed unless the API user
    // holds the resubscribe permission (422 "Unsubscribed contact cannot be re-subscribed").
    if (
      err instanceof ActiveCampaignApiError &&
      err.status === 422 &&
      /re-?subscribe/i.test(err.rawBody || "")
    ) {
      throw toolError(
        "PRECONDITION",
        `${address} unsubscribed from ${target.name} earlier, and ActiveCampaign does not let this ` +
          "connection subscribe them again. Ask them to sign up again through your website form, " +
          "or hand the conversation to the team.",
      );
    }
    throw err;
  }
  return {
    list: target.name,
    contactCreated: created,
    summary: `Subscribed ${address} to ${target.name}.`,
  };
}

async function unsubscribe({ email, list }, extra) {
  const address = contactEmailFor(extra, email);
  const contact = await ac.findContactByEmail(address);
  if (!contact) {
    return {
      unsubscribedFrom: [],
      summary: `${address} is not in ActiveCampaign, so they receive no emails from these lists.`,
    };
  }
  const current = await memberships(contact.id);
  const lists = await ac.getLists();
  const all =
    !text(list) || /^(all|every|todas?|tudo)( lists?| as listas)?$/i.test(String(list).trim());

  let targets;
  if (all) {
    targets = lists.filter((l) => [0, 1].includes(current.get(String(l.id))));
  } else {
    const chosen = await ac.resolveList(list);
    const status = current.get(String(chosen.id));
    if (status === 2) {
      return {
        unsubscribedFrom: [],
        summary: `${address} is already unsubscribed from ${chosen.name}.`,
      };
    }
    if (status === undefined) {
      return {
        unsubscribedFrom: [],
        summary: `${address} is not on ${chosen.name}, so they get nothing from it.`,
      };
    }
    targets = [chosen];
  }
  if (!targets.length) {
    return { unsubscribedFrom: [], summary: `${address} is not subscribed to any list.` };
  }

  const done = [];
  for (const target of targets) {
    try {
      await acApi("POST", "/contactLists", {
        body: { contactList: { list: Number(target.id), contact: Number(contact.id), status: 2 } },
      });
    } catch (err) {
      if (!done.length) throw err;
      throw toolError(
        err?.code === "OUTCOME_UNKNOWN" ? "OUTCOME_UNKNOWN" : "PROVIDER_REFUSED",
        `Unsubscribed ${address} from ${done.join(", ")}, but not from ${target.name}: ${err.message} ` +
          "Tell the customer which lists are done and hand the rest to the team.",
        { details: { unsubscribedFrom: done, failedOn: target.name } },
      );
    }
    done.push(target.name);
  }
  return {
    unsubscribedFrom: done,
    summary: `Unsubscribed ${address} from ${done.join(", ")}. It takes effect immediately.`,
  };
}

async function trackEvent({ email, event, event_data }, extra) {
  const address = contactEmailFor(extra, email);
  const name = text(event);
  if (!name) throw toolError("BAD_INPUT", "Which event? Pass its name, e.g. requested_callback.");
  // The event log is only written for an existing contact (per the tracking guide).
  await ac.requireContact(address);

  const form = new URLSearchParams({
    actid: String(process.env.ACTIVECAMPAIGN_EVENT_ACCOUNT_ID || "").trim(),
    key: String(process.env.ACTIVECAMPAIGN_EVENT_KEY || "").trim(),
    event: name,
    visit: JSON.stringify({ email: address }),
  });
  if (text(event_data)) form.set("eventdata", text(event_data));

  let response;
  try {
    response = await fetch(EVENT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    throw networkFailure("POST", "/event", err);
  }
  const raw = await response.text();
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok || Number(parsed?.success) !== 1) {
    if (response.status === 429) {
      throw toolError(
        "RATE_LIMITED",
        "ActiveCampaign is rate limiting events. Try again in a moment.",
      );
    }
    const reason =
      typeof parsed?.message === "string" && parsed.message
        ? parsed.message
        : `HTTP ${response.status}`;
    throw toolError(
      "PROVIDER_REFUSED",
      `ActiveCampaign did not record the event "${name}": ${reason}. Check that event tracking is ` +
        "enabled and the event key in the plugin settings is current.",
      { details: { status: response.status } },
    );
  }
  return { event: name, summary: `Recorded the event "${name}" for ${address} in ActiveCampaign.` };
}

function registerMarketingTools(server, { eventTracking = false } = {}) {
  server.tool(
    "activecampaign_add_tag",
    "Add one of your existing ActiveCampaign tags to the customer's contact, e.g. 'vip' or " +
      "'requested-callback'. Tags are matched by exact name (any case); unknown tags are refused " +
      "with similar names, never created. Tags can start automations your team set up.",
    {
      email: EMAIL_ARG,
      tag: z.string().describe("Tag name as it appears in ActiveCampaign, e.g. vip."),
    },
    handle(addTag),
  );

  server.tool(
    "activecampaign_remove_tag",
    "Remove a tag from the customer's contact. Succeeds without change when they do not have it.",
    {
      email: EMAIL_ARG,
      tag: z.string().describe("Tag name as it appears in ActiveCampaign, e.g. trial-user."),
    },
    handle(removeTag),
  );

  server.tool(
    "activecampaign_subscribe_to_list",
    "Subscribe the customer to one of your ActiveCampaign lists (e.g. Newsletter) when THEY ask " +
      "to receive it. Only for the verified customer's own email (not in the playground). " +
      "Creates the contact if the email is new. List names are matched " +
      "leniently; ambiguous or unknown names return the available lists. Someone who " +
      "unsubscribed earlier may need to sign up again through your form.",
    {
      email: EMAIL_ARG,
      list: z.string().describe("List name or id, e.g. Newsletter."),
    },
    handle(subscribe),
  );

  server.tool(
    "activecampaign_unsubscribe",
    "Unsubscribe the customer from one list, or from every list when no list is given ('stop " +
      "emailing me'). Takes effect immediately; do it as soon as the customer asks, without " +
      "arguing. Succeeds without change when they are not subscribed.",
    {
      email: EMAIL_ARG,
      list: z
        .string()
        .optional()
        .describe(
          "List name or id to leave, e.g. Newsletter. Leave empty (or 'all') to leave every list.",
        ),
    },
    handle(unsubscribe),
  );

  if (eventTracking) {
    server.tool(
      "activecampaign_track_event",
      "Record a custom event on the customer's contact (e.g. 'requested_callback', " +
        "'asked_for_quote') so ActiveCampaign automations and segments can react to it. Use " +
        "the event names your team's playbook gives you. The contact must already exist.",
      {
        email: EMAIL_ARG,
        event: z.string().describe("Event name, e.g. requested_callback."),
        event_data: z
          .string()
          .optional()
          .describe("Optional short detail stored with the event, e.g. 'Plan: Pro, 20 seats'."),
      },
      handle(trackEvent),
    );
  }
}

module.exports = { registerMarketingTools, EVENT_URL };
