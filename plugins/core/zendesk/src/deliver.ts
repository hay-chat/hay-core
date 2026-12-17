/**
 * Outbound (channel mode): core's ChannelDeliveryService posts each reply for
 * a Zendesk conversation to POST /deliver, and it goes on the ticket as a
 * public comment by the API user. Zendesk emails it to the requester the way
 * it sends any agent reply.
 *
 * The /deliver contract: 503 or 429 only when Zendesk certainly took nothing
 * (core retries), 200 with success:false for a final refusal (a closed or
 * deleted ticket), 200 with the comment id when it went out.
 */

import { zendesk, ZendeskError, type Fetch, type Json, type ZendeskCredentials } from "./client.js";
import { CHANNEL } from "./webhook.js";

export interface DeliverRequest {
  content?: string;
  messageId?: string;
  conversationId?: string;
  conversationMetadata?: Record<string, unknown> | null;
}

export interface DeliverReply {
  status: number;
  body: { success: boolean; providerMessageId?: string; error?: string };
  retryAfter?: number;
}

/** The Zendesk ticket a conversation belongs to (stored by messages.receive as the external id). */
export function ticketIdOf(metadata: DeliverRequest["conversationMetadata"]): string | null {
  const id = (metadata?.[CHANNEL] as Json | undefined)?.conversationId;
  const text = typeof id === "number" ? String(id) : typeof id === "string" ? id : "";
  return /^\d{1,20}$/.test(text) ? text : null;
}

/** The new comment's id: the Comment event of the update's audit. */
function commentIdOf(reply: Json): string | undefined {
  const events = ((reply.audit as Json | undefined)?.events ?? []) as Json[];
  const comment = Array.isArray(events) ? events.find((event) => event.type === "Comment") : null;
  return comment?.id === undefined || comment?.id === null ? undefined : String(comment.id);
}

export async function deliver(
  creds: ZendeskCredentials | null,
  request: DeliverRequest,
  fetchImpl: Fetch = fetch,
): Promise<DeliverReply> {
  if (!creds) {
    return { status: 503, body: { success: false, error: "Zendesk channel is not set up" } };
  }
  const ticketId = ticketIdOf(request.conversationMetadata);
  if (!ticketId) {
    return { status: 200, body: { success: false, error: "missing_zendesk_ticket_id" } };
  }
  const content = (request.content ?? "").trim();
  if (!content) return { status: 200, body: { success: false, error: "empty_content" } };

  try {
    const reply = await zendesk(creds, fetchImpl, "PUT", `/tickets/${ticketId}.json`, {
      ticket: { comment: { body: content, public: true } },
    });
    return { status: 200, body: { success: true, providerMessageId: commentIdOf(reply) } };
  } catch (error) {
    if (error instanceof ZendeskError) {
      if (error.status === 429 || error.status === 503) {
        return {
          status: error.status,
          body: { success: false, error: `zendesk_${error.status}` },
          retryAfter: error.retryAfter,
        };
      }
      // 404 deleted ticket, 422 closed ticket, 401/403 lost access: retrying will not help.
      return { status: 200, body: { success: false, error: `zendesk_${error.status}` } };
    }
    // The request never got an answer (network): nothing was taken.
    return { status: 503, body: { success: false, error: "zendesk_unreachable" } };
  }
}
