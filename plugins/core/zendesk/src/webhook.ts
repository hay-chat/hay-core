/**
 * Inbound (channel mode): Zendesk's trigger calls POST /webhook with a ticket
 * id on every public comment. The worker checks the signature, reads the
 * ticket and its newest comments from the API, and forwards each new one to
 * Hay.chat with messages.receive.
 *
 *   end user's comment  -> a customer message (starts or continues the conversation)
 *   agent's comment     -> a human agent message (Hay.chat stops answering)
 *   the API user's own  -> skipped: it is the AI's reply coming back
 *
 * One Zendesk ticket is one Hay.chat conversation (externalConversationId is
 * the ticket id), and the customer is always the ticket's requester.
 */

import crypto from "node:crypto";
import { list, zendesk, type Fetch, type Json, type ZendeskCredentials } from "./client.js";
import { HAY_TICKET_TAG } from "./tickets.js";

export const CHANNEL = "zendesk";

/** A signature older (or newer) than this is refused, so a captured call cannot be replayed. */
const REPLAY_WINDOW_MS = 5 * 60 * 1000;

/** Comments read per call. A burst of comments between two calls is still caught. */
const RECENT_COMMENTS = 5;

/** Comments older than this before the newest one are not forwarded (history from before the channel). */
const BURST_WINDOW_MS = 10 * 60 * 1000;

export interface ChannelRuntime {
  creds: ZendeskCredentials;
  signingSecret: string;
  /** The Zendesk user the API token belongs to: the author of the AI's replies. */
  apiUserId: number;
}

export interface ReceiveInput {
  from: string;
  content: string;
  channel: string;
  senderType: "customer" | "human_agent";
  externalConversationId: string;
  title?: string;
  metadata: Record<string, unknown>;
}

export interface WebhookDeps {
  getChannel: () => ChannelRuntime | null;
  receive: (input: ReceiveInput) => Promise<unknown>;
  fetchImpl?: Fetch;
  now?: () => number;
}

export interface WebhookRequest {
  rawBody: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface WebhookReply {
  status: number;
  body: Record<string, unknown>;
}

function header(headers: WebhookRequest["headers"], name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined;
}

/**
 * Zendesk signs `timestamp + rawBody` with HMAC-SHA256 and sends the base64
 * digest in X-Zendesk-Webhook-Signature.
 *
 * @see https://developer.zendesk.com/documentation/webhooks/verifying/
 */
export function verifySignature(
  secret: string,
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  now: number,
): { ok: true } | { ok: false; reason: string } {
  if (!timestamp || !signature) return { ok: false, reason: "missing_signature_headers" };
  const signedAt = Date.parse(timestamp);
  if (!Number.isFinite(signedAt)) return { ok: false, reason: "invalid_timestamp" };
  if (Math.abs(now - signedAt) > REPLAY_WINDOW_MS) return { ok: false, reason: "stale_timestamp" };

  const expected = Buffer.from(
    crypto
      .createHmac("sha256", secret)
      .update(timestamp + rawBody)
      .digest("base64"),
  );
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "signature_mismatch" };
  }
  return { ok: true };
}

function ticketIdOf(body: unknown): string | null {
  const id = (body as Json | null)?.ticket_id;
  const text = typeof id === "number" ? String(id) : typeof id === "string" ? id.trim() : "";
  return /^\d{1,20}$/.test(text) ? text : null;
}

function byId(users: Json[], id: unknown): Json | undefined {
  return users.find((user) => user.id === id);
}

/** The customer's identity: their email (the same customer as on the email channel), else their Zendesk id. */
export function customerIdentity(requester: Json | undefined, requesterId: unknown): string {
  const email = typeof requester?.email === "string" ? requester.email.trim().toLowerCase() : "";
  return email || `zendesk:${String(requesterId)}`;
}

/**
 * The requester's email, only when it says who is writing and who reads the
 * answer: Zendesk verified the user and nobody else is copied on the ticket.
 * Null (not undefined), so Hay.chat replaces an address it stored earlier.
 */
function attestedEmail(ticket: Json, requester: Json | undefined): string | null {
  const copied = [ticket.collaborator_ids, ticket.email_cc_ids, ticket.follower_ids].some(
    (ids) => list(ids).length > 0,
  );
  if (copied || requester?.verified !== true) return null;
  return typeof requester.email === "string" ? requester.email : null;
}

/**
 * The comments to forward, oldest first: the newest public ones, written close
 * to the newest, not by the API user. Core skips any it already took (mid).
 */
export function commentsToForward(comments: Json[], apiUserId: number): Json[] {
  const dated = comments
    .map((comment) => ({ comment, at: Date.parse(String(comment.created_at)) }))
    .filter(({ at }) => Number.isFinite(at))
    .sort((a, b) => a.at - b.at);
  const newest = dated.length ? dated[dated.length - 1].at : undefined;
  if (newest === undefined) return [];
  return dated
    .filter(({ at }) => newest - at <= BURST_WINDOW_MS)
    .map(({ comment }) => comment)
    .filter((comment) => comment.public === true && comment.author_id !== apiUserId);
}

export async function handleWebhook(req: WebhookRequest, deps: WebhookDeps): Promise<WebhookReply> {
  const channel = deps.getChannel();
  if (!channel) return { status: 503, body: { error: "Zendesk channel is not set up" } };

  const rawBody = req.rawBody ?? "";
  if (!rawBody) return { status: 400, body: { error: "Missing raw body" } };

  const verified = verifySignature(
    channel.signingSecret,
    rawBody,
    header(req.headers, "x-zendesk-webhook-signature-timestamp"),
    header(req.headers, "x-zendesk-webhook-signature"),
    (deps.now ?? Date.now)(),
  );
  if (!verified.ok) {
    return { status: 401, body: { error: "Invalid signature", reason: verified.reason } };
  }

  const ticketId = ticketIdOf(req.body);
  if (!ticketId) return { status: 200, body: { received: true, ignored: "no_ticket_id" } };

  const fetchImpl = deps.fetchImpl ?? fetch;
  const ticketReply = await zendesk(
    channel.creds,
    fetchImpl,
    "GET",
    `/tickets/${ticketId}.json?include=users`,
  );
  const ticket = (ticketReply.ticket ?? {}) as Json;
  if (Array.isArray(ticket.tags) && ticket.tags.includes(HAY_TICKET_TAG)) {
    return { status: 200, body: { received: true, ignored: "handoff_ticket" } };
  }

  const commentsReply = await zendesk(
    channel.creds,
    fetchImpl,
    "GET",
    `/tickets/${ticketId}/comments.json?sort_order=desc&per_page=${RECENT_COMMENTS}&include=users`,
  );
  const users = [...list(ticketReply.users), ...list(commentsReply.users)];
  const requester = byId(users, ticket.requester_id);
  const from = customerIdentity(requester, ticket.requester_id);

  let forwarded = 0;
  for (const comment of commentsToForward(list(commentsReply.comments), channel.apiUserId)) {
    const content = String(comment.plain_body ?? comment.body ?? "").trim();
    // TODO: forward attachments (media.upload) once a ticket comment's files are needed.
    if (!content) continue;
    const role = byId(users, comment.author_id)?.role;
    if (role !== "end-user" && role !== "agent" && role !== "admin") continue;
    // The conversation is the requester's: someone else copied on the ticket does not speak as them.
    if (role === "end-user" && comment.author_id !== ticket.requester_id) continue;

    await deps.receive({
      from,
      content,
      channel: CHANNEL,
      senderType: role === "end-user" ? "customer" : "human_agent",
      externalConversationId: ticketId,
      title: typeof ticket.subject === "string" ? ticket.subject.slice(0, 255) : undefined,
      metadata: {
        // Core skips a comment it already took (Zendesk retries, the next call re-reading it).
        mid: String(comment.id),
        email: attestedEmail(ticket, requester),
        profileName: typeof requester?.name === "string" ? requester.name : undefined,
        zendeskUserId: ticket.requester_id,
        zendeskTicketId: Number(ticketId),
      },
    });
    forwarded += 1;
  }

  return { status: 200, body: { received: true, forwarded } };
}
