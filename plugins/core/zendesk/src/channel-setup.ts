/**
 * Channel mode setup: the Zendesk webhook that calls Hay.chat and the trigger
 * that fires it on every public ticket comment.
 *
 * Both are found by what they point at (the webhook's endpoint, the trigger's
 * webhook action), so setting up twice reuses them, and each Hay.chat
 * organization connected to the same Zendesk account gets its own pair.
 *
 * @see https://developer.zendesk.com/api-reference/webhooks/webhooks-api/webhooks/
 * @see https://developer.zendesk.com/api-reference/ticketing/business-rules/triggers/
 */

import { list, zendesk, type Fetch, type Json, type ZendeskCredentials } from "./client.js";
import { HAY_TICKET_TAG } from "./tickets.js";

export const WEBHOOK_NAME = "Hay.chat channel";
export const TRIGGER_TITLE = "Hay.chat channel: send public ticket comments to Hay.chat";

/**
 * What the trigger sends. Only the ticket id: the worker reads the ticket and
 * its newest comment from the API, so nothing in the body is trusted beyond it.
 */
export const TRIGGER_BODY = JSON.stringify({ ticket_id: "{{ticket.id}}" });

export interface ChannelSetup {
  webhookId: string;
  triggerId: string;
  /** Zendesk signs every call with it (X-Zendesk-Webhook-Signature). */
  signingSecret: string;
}

/**
 * The public URL Zendesk calls, or null when this server has none Zendesk can
 * reach (Zendesk only calls public https endpoints).
 */
export function channelWebhookUrl(
  publicUrl: string | undefined,
  pluginId: string | undefined,
  orgId: string,
): string | null {
  if (!publicUrl || !pluginId) return null;
  let base: URL;
  try {
    base = new URL(publicUrl);
  } catch {
    return null;
  }
  if (base.protocol !== "https:" || /^(localhost|127\.|0\.0\.0\.0)/.test(base.hostname)) {
    return null;
  }
  return `${base.origin}/v1/plugins/${encodeURIComponent(pluginId)}/webhook?organizationId=${encodeURIComponent(orgId)}`;
}

/** The trigger, as Zendesk wants it: public comments, except on Hay.chat's own hand-off tickets. */
export function triggerPayload(webhookId: string): Json {
  return {
    title: TRIGGER_TITLE,
    active: true,
    conditions: {
      all: [
        { field: "comment_is_public", operator: "is", value: "true" },
        // A hand-off ticket Hay.chat raised from another channel already has a
        // conversation in Hay.chat; it must not start a second one.
        { field: "current_tags", operator: "not_includes", value: HAY_TICKET_TAG },
      ],
      any: [],
    },
    actions: [{ field: "notification_webhook", value: [webhookId, TRIGGER_BODY] }],
  };
}

async function findWebhooks(
  creds: ZendeskCredentials,
  fetchImpl: Fetch,
  url: string,
): Promise<Json[]> {
  const found = await zendesk(
    creds,
    fetchImpl,
    "GET",
    `/webhooks?filter[name_contains]=${encodeURIComponent(WEBHOOK_NAME)}&page[size]=100`,
  );
  return list(found.webhooks).filter((hook) => hook.endpoint === url);
}

async function findTriggers(
  creds: ZendeskCredentials,
  fetchImpl: Fetch,
  webhookIds: string[],
): Promise<Json[]> {
  const found = await zendesk(
    creds,
    fetchImpl,
    "GET",
    `/triggers/search.json?query=${encodeURIComponent(TRIGGER_TITLE)}`,
  );
  return list(found.triggers).filter((trigger) =>
    list(trigger.actions).some(
      (action) =>
        action.field === "notification_webhook" &&
        Array.isArray(action.value) &&
        webhookIds.includes(String(action.value[0])),
    ),
  );
}

/** Create the webhook and trigger unless they exist, and read the signing secret. */
export async function ensureChannel(
  creds: ZendeskCredentials,
  url: string,
  fetchImpl: Fetch = fetch,
): Promise<ChannelSetup> {
  let webhook = (await findWebhooks(creds, fetchImpl, url))[0];
  if (!webhook) {
    const created = await zendesk(creds, fetchImpl, "POST", "/webhooks", {
      webhook: {
        name: WEBHOOK_NAME,
        description: "Sends public ticket comments to Hay.chat, which answers them as the AI.",
        status: "active",
        endpoint: url,
        http_method: "POST",
        request_format: "json",
        subscriptions: ["conditional_ticket_events"],
      },
    });
    webhook = created.webhook as Json;
  }
  const webhookId = String(webhook.id);

  let trigger = (await findTriggers(creds, fetchImpl, [webhookId]))[0];
  if (!trigger) {
    const created = await zendesk(creds, fetchImpl, "POST", "/triggers.json", {
      trigger: triggerPayload(webhookId),
    });
    trigger = created.trigger as Json;
  } else if (trigger.active === false) {
    // A trigger someone switched off in Zendesk is switched back on: channel
    // mode is on in Hay.chat, and that is where it is turned off.
    await zendesk(creds, fetchImpl, "PUT", `/triggers/${trigger.id}.json`, {
      trigger: { active: true },
    });
  }

  const secret = await zendesk(creds, fetchImpl, "GET", `/webhooks/${webhookId}/signing_secret`);
  const signingSecret = (secret.signing_secret as Json | undefined)?.secret;
  if (typeof signingSecret !== "string" || !signingSecret) {
    throw new Error("Zendesk did not return the webhook signing secret");
  }

  return { webhookId, triggerId: String(trigger.id), signingSecret };
}

/**
 * Delete the trigger, then the webhook (Zendesk refuses to delete a webhook a
 * trigger still uses). Returns how many of each were removed.
 */
export async function removeChannel(
  creds: ZendeskCredentials,
  url: string,
  fetchImpl: Fetch = fetch,
): Promise<{ webhooks: number; triggers: number }> {
  const webhooks = await findWebhooks(creds, fetchImpl, url);
  if (!webhooks.length) return { webhooks: 0, triggers: 0 };
  const ids = webhooks.map((hook) => String(hook.id));
  const triggers = await findTriggers(creds, fetchImpl, ids);
  for (const trigger of triggers) {
    await zendesk(creds, fetchImpl, "DELETE", `/triggers/${trigger.id}.json`);
  }
  for (const id of ids) {
    await zendesk(creds, fetchImpl, "DELETE", `/webhooks/${id}`);
  }
  return { webhooks: ids.length, triggers: triggers.length };
}
