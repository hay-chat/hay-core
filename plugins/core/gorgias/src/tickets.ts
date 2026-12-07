/**
 * Hand-off tickets (`tickets` capability): the prefill form read from the
 * merchant's Gorgias account, and raising one ticket for a conversation the
 * team could not take. Core decides when; this file only talks to Gorgias.
 *
 * The ticket carries one internal note (summary, contact details, link and
 * transcript) written by the connected Gorgias user, so the team's first public
 * reply is what reaches the customer.
 *
 * @see https://developers.gorgias.com/reference/create-ticket
 * @see https://developers.gorgias.com/docs/create-a-ticket-using-api (internal-note message)
 */

import type {
  TicketCreateRequest,
  TicketCreateResponse,
  TicketFieldValue,
  TicketFormResponse,
} from "@hay/plugin-sdk";
import { apiBaseUrl, type GorgiasConnection } from "./connection.js";

type Fetch = typeof fetch;
type Json = Record<string, unknown>;

/** Every ticket Hay.chat raises carries this tag, so the team can build views and rules on it. */
export const HAY_TICKET_TAG = "hay-handoff";

const PRIORITIES = ["low", "normal", "high", "critical"];
/** Gorgias refuses subjects longer than 998 characters. */
const MAX_SUBJECT = 998;
const REQUEST_TIMEOUT_MS = 20000;

class GorgiasError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function gorgias(
  connection: GorgiasConnection,
  fetchImpl: Fetch,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Json> {
  const response = await fetchImpl(`${apiBaseUrl(connection.subdomain)}${path}`, {
    method,
    headers: {
      Authorization: connection.authorization,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new GorgiasError(response.status, detail.slice(0, 500) || response.statusText);
  }
  return (await response.json()) as Json;
}

function failure(error: unknown): {
  ok: false;
  code: "NOT_CONNECTED" | "INVALID_FIELDS" | "PROVIDER_ERROR";
  message: string;
} {
  if (error instanceof GorgiasError) {
    if (error.status === 401 || error.status === 403) {
      return { ok: false, code: "NOT_CONNECTED", message: "Gorgias rejected the credentials" };
    }
    if (error.status === 400) {
      return {
        ok: false,
        code: "INVALID_FIELDS",
        message: `Gorgias refused the ticket: ${error.message}`,
      };
    }
    return { ok: false, code: "PROVIDER_ERROR", message: `Gorgias answered ${error.status}` };
  }
  return { ok: false, code: "PROVIDER_ERROR", message: "Gorgias could not be reached" };
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? (value as Json[]) : [];
}

/** The fields a merchant can prefill, from their account. */
export async function readTicketForm(
  connection: GorgiasConnection,
  fetchImpl: Fetch = fetch,
): Promise<TicketFormResponse> {
  try {
    // TODO: follow meta.next_cursor for accounts with more than 100 teams.
    const teams = await gorgias(connection, fetchImpl, "GET", "/api/teams?limit=100");
    return {
      ok: true,
      fields: [
        {
          key: "team_id",
          label: "Team",
          type: "select",
          options: list(teams.data).map((team) => ({
            value: String(team.id),
            label: String(team.name),
          })),
        },
        {
          key: "priority",
          label: "Priority",
          type: "select",
          options: PRIORITIES.map((value) => ({
            value,
            label: value[0].toUpperCase() + value.slice(1),
          })),
        },
        {
          key: "tags",
          label: "Tags",
          type: "text",
          description: `Separated by commas. "${HAY_TICKET_TAG}" is always added.`,
        },
      ],
    };
  } catch (error) {
    return failure(error);
  }
}

function present(value: TicketFieldValue | undefined): value is TicketFieldValue {
  if (value === undefined || value === null || value === "") return false;
  return !Array.isArray(value) || value.length > 0;
}

function splitTags(value: TicketFieldValue | undefined): string[] {
  if (!present(value)) return [];
  const raw = Array.isArray(value) ? value : String(value).split(",");
  return raw.map((tag) => tag.trim()).filter(Boolean);
}

/** The Gorgias ticket payload for a hand-off. Pure, so it is tested without the network. */
export function toGorgiasTicket(request: TicketCreateRequest, senderUserId: number): Json {
  const { fields, requester } = request;

  const reachBy = [
    requester.email ? `Email: ${requester.email}` : null,
    requester.phone ? `Phone: ${requester.phone}` : null,
  ].filter(Boolean);
  const body = [
    request.summary.trim(),
    reachBy.length ? `Customer: ${[requester.name, ...reachBy].filter(Boolean).join(" · ")}` : null,
    request.conversation.url ? `Conversation in Hay.chat: ${request.conversation.url}` : null,
    `--- Conversation ---\n${request.transcript.trim()}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const tags = [...new Set([HAY_TICKET_TAG, ...splitTags(fields.tags)])];
  const ticket: Json = {
    subject: request.subject.trim().slice(0, MAX_SUBJECT),
    channel: "api",
    via: "api",
    from_agent: true,
    status: "open",
    tags: tags.map((name) => ({ name })),
    messages: [
      {
        channel: "internal-note",
        via: "internal-note",
        from_agent: true,
        public: false,
        sender: { id: senderUserId },
        body_text: body,
      },
    ],
  };
  // The create-ticket customer takes an id, email or name only. Without an email
  // the phone stays in the note for the team.
  // TODO(verify): whether Gorgias accepts a ticket without a customer (phone-only hand-offs).
  if (requester.email) {
    ticket.customer = {
      email: requester.email,
      ...(requester.name ? { name: requester.name } : {}),
    };
  }

  if (present(fields.priority) && PRIORITIES.includes(String(fields.priority))) {
    ticket.priority = String(fields.priority);
  }
  const teamId = Number(fields.team_id);
  if (present(fields.team_id) && Number.isInteger(teamId) && teamId > 0) {
    ticket.assignee_team = { id: teamId };
  }
  return ticket;
}

export async function createTicket(
  connection: GorgiasConnection,
  request: TicketCreateRequest,
  fetchImpl: Fetch = fetch,
): Promise<TicketCreateResponse> {
  try {
    // The note must be written by an existing user; notes from unknown senders
    // fall back to "Gorgias Bot", which Gorgias is deprecating. 0 = the caller.
    const me = await gorgias(connection, fetchImpl, "GET", "/api/users/0");
    const senderId = Number(me.id);
    if (!Number.isInteger(senderId)) {
      return { ok: false, code: "PROVIDER_ERROR", message: "Gorgias did not return the API user" };
    }
    const result = await gorgias(
      connection,
      fetchImpl,
      "POST",
      "/api/tickets",
      toGorgiasTicket(request, senderId),
    );
    if (result.id === undefined || result.id === null) {
      return { ok: false, code: "PROVIDER_ERROR", message: "Gorgias did not return a ticket" };
    }
    // TODO(verify): the helpdesk URL shape (/app/ticket/<id>) is not in the API docs.
    return {
      ok: true,
      ticketId: String(result.id),
      ticketUrl: `${apiBaseUrl(connection.subdomain)}/app/ticket/${result.id}`,
    };
  } catch (error) {
    return failure(error);
  }
}
