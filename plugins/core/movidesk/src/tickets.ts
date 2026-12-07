/**
 * Hand-off tickets (`tickets` capability): the prefill form and raising one
 * ticket for a conversation the team could not take. Core decides when; this
 * file only talks to Movidesk.
 *
 * A Movidesk ticket needs a registered client person, an author (`createdBy`)
 * and at least one action. The customer-visible (public) action is a short
 * neutral line; the summary, contact details, Hay.chat link and transcript go
 * in an internal action on the same ticket, for the team only. Both actions
 * are sent in the one POST, so there is no half-made ticket.
 *
 * Movidesk has no documented API for listing categories or urgencies, so the
 * form offers them as text the merchant types exactly as named in Movidesk.
 *
 * Docs: https://atendimento.movidesk.com/kb/article/256/movidesk-ticket-api
 *       https://atendimento.movidesk.com/kb/en/article/189/movidesk-api-people
 */

import type {
  TicketCreateRequest,
  TicketCreateResponse,
  TicketFieldValue,
  TicketFormResponse,
} from "@hay/plugin-sdk";
import {
  findPeopleByEmail,
  movidesk,
  MovideskError,
  PERSON,
  PROFILE_AGENT,
  PROFILE_CLIENT,
  type Json,
  type MovideskConnection,
} from "./movidesk.js";

type Fetch = typeof fetch;

/** Every ticket Hay.chat raises carries this tag, so the team can build views and triggers on it. */
export const HAY_TICKET_TAG = "hay_chat_handoff";

/** Ticket `type` 2 = public; action `type` 1 = internal, 2 = public. */
const TICKET_PUBLIC = 2;
const ACTION_INTERNAL = 1;
const ACTION_PUBLIC = 2;

/** The customer-visible first action; everything written for the team is internal. */
export const HANDOFF_DESCRIPTION =
  "We received your request from our chat. Our team will reply here.";

function failure(error: unknown): {
  ok: false;
  code: "NOT_CONNECTED" | "INVALID_FIELDS" | "PROVIDER_ERROR";
  message: string;
} {
  if (error instanceof MovideskError) {
    if (error.status === 401 || error.status === 403) {
      return { ok: false, code: "NOT_CONNECTED", message: "Movidesk rejected the API key" };
    }
    if (error.status === 400) {
      return {
        ok: false,
        code: "INVALID_FIELDS",
        message: `Movidesk refused the ticket: ${error.message}`,
      };
    }
    if (error.status === 0) {
      return { ok: false, code: "PROVIDER_ERROR", message: "Movidesk could not be reached" };
    }
    return { ok: false, code: "PROVIDER_ERROR", message: `Movidesk answered ${error.status}` };
  }
  return { ok: false, code: "PROVIDER_ERROR", message: "Movidesk could not be reached" };
}

/** The fields a merchant can prefill. Nothing to read from Movidesk, so no request is spent. */
export function readTicketForm(): TicketFormResponse {
  return {
    ok: true,
    fields: [
      {
        key: "category",
        label: "Category",
        type: "text",
        description: "Exactly as named in Movidesk; it must be allowed for public tickets.",
      },
      {
        key: "urgency",
        label: "Urgency",
        type: "text",
        description: "Exactly as named in Movidesk, e.g. Alta.",
      },
      {
        key: "tags",
        label: "Tags",
        type: "text",
        description: `Separated by spaces or commas. "${HAY_TICKET_TAG}" is always added.`,
      },
    ],
  };
}

function text(value: TicketFieldValue | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = (Array.isArray(value) ? value.join(" ") : String(value)).trim();
  return s || undefined;
}

function splitTags(value: TicketFieldValue | undefined): string[] {
  const raw = text(value);
  return raw ? raw.split(/[\s,]+/).filter(Boolean) : [];
}

/** Text → the HTML Movidesk reads in an action `description`. */
export function toHtml(value: string): string {
  return value
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, "<br>");
}

/** The internal action for the team: the summary, how to reach the customer, the Hay.chat link, the transcript. */
export function handoffNote(request: TicketCreateRequest): string {
  const { requester } = request;
  const reachBy = [
    requester.email ? `Email: ${requester.email}` : null,
    requester.phone ? `Phone: ${requester.phone}` : null,
  ].filter(Boolean);
  return toHtml(
    [
      request.summary.trim(),
      reachBy.length
        ? `Customer: ${[requester.name, ...reachBy].filter(Boolean).join(" · ")}`
        : null,
      request.conversation.url ? `Conversation in Hay.chat: ${request.conversation.url}` : null,
      request.transcript.trim() ? `--- Conversation ---\n${request.transcript.trim()}` : null,
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
}

/** The Movidesk ticket for a hand-off. Pure, so it is tested without the network. */
export function toMovideskTicket(
  request: TicketCreateRequest,
  agentId: string,
  client: { id: string; personType: number; profileType: number },
): Json {
  const author = { id: agentId };
  const ticket: Json = {
    type: TICKET_PUBLIC,
    subject: request.subject.trim(),
    createdBy: author,
    clients: [client],
    actions: [
      { type: ACTION_PUBLIC, description: toHtml(HANDOFF_DESCRIPTION), createdBy: author },
      { type: ACTION_INTERNAL, description: handoffNote(request), createdBy: author },
    ],
    tags: [...new Set([HAY_TICKET_TAG, ...splitTags(request.fields.tags)])],
  };
  const category = text(request.fields.category);
  if (category) ticket.category = category;
  const urgency = text(request.fields.urgency);
  if (urgency) ticket.urgency = urgency;
  return ticket;
}

/** The id Movidesk returns for a POST: a bare number/string, or an object with `id`. */
function idFrom(created: unknown): string | null {
  if (created && typeof created === "object" && (created as Json).id !== undefined) {
    return String((created as Json).id);
  }
  if (typeof created === "number" || (typeof created === "string" && created)) {
    return String(created);
  }
  return null;
}

/** The existing client with this email, or a new person for the requester. */
async function findOrCreateClient(
  conn: MovideskConnection,
  requester: TicketCreateRequest["requester"],
  fetchImpl: Fetch,
): Promise<{ id: string; personType: number; profileType: number } | null> {
  const email = requester.email?.trim().toLowerCase();
  const phone = requester.phone?.trim();
  if (email) {
    const existing = (await findPeopleByEmail(conn.token, email, fetchImpl)).find(
      (p) => p.profileType !== PROFILE_AGENT && p.id !== undefined,
    );
    if (existing) {
      return {
        id: String(existing.id),
        personType: typeof existing.personType === "number" ? existing.personType : PERSON,
        profileType:
          typeof existing.profileType === "number" ? existing.profileType : PROFILE_CLIENT,
      };
    }
  }
  const person: Json = {
    isActive: true,
    personType: PERSON,
    profileType: PROFILE_CLIENT,
    businessName: (requester.name?.trim() || email || phone || "Hay.chat customer").slice(0, 128),
  };
  if (email) person.emails = [{ emailType: "Profissional", email, isDefault: true }];
  if (phone) {
    person.contacts = [{ contactType: "Telefone celular", contact: phone, isDefault: true }];
  }
  const id = idFrom(await movidesk(conn.token, "POST", "/persons", { body: person }, fetchImpl));
  return id ? { id, personType: PERSON, profileType: PROFILE_CLIENT } : null;
}

export async function createTicket(
  conn: MovideskConnection,
  request: TicketCreateRequest,
  fetchImpl: Fetch = fetch,
): Promise<TicketCreateResponse> {
  try {
    const client = await findOrCreateClient(conn, request.requester, fetchImpl);
    if (!client) {
      return {
        ok: false,
        code: "PROVIDER_ERROR",
        message: "Movidesk did not return the customer record",
      };
    }
    const created = await movidesk(
      conn.token,
      "POST",
      "/tickets",
      {
        query: { returnAllProperties: "false" },
        body: toMovideskTicket(request, conn.agentId, client),
      },
      fetchImpl,
    );
    const id = idFrom(created);
    if (!id)
      return { ok: false, code: "PROVIDER_ERROR", message: "Movidesk did not return a ticket" };
    return { ok: true, ticketId: id };
  } catch (error) {
    return failure(error);
  }
}
