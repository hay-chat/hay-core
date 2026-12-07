/**
 * Hand-off tickets (`tickets` capability): the prefill form read from the
 * merchant's Intercom workspace, and handing one conversation to the team when
 * nobody in Hay.chat could take it. Core decides when; this file only talks to
 * Intercom.
 *
 * A hand-off is an Intercom conversation, not an Intercom ticket: conversations
 * exist on every plan and need no ticket type set up. Steps:
 *   GET /me → POST /contacts/search (or POST /contacts, a lead) → POST /conversations
 *   → POST /conversations/{id}/reply (internal note) → /parts (assignment) → /tags
 *
 * TODO: offer the workspace's Customer ticket types (GET /ticket_types) and raise
 * an Intercom ticket (POST /tickets) when the merchant picks one.
 */

import type {
  TicketCreateRequest,
  TicketCreateResponse,
  TicketFieldValue,
  TicketFormField,
  TicketFormResponse,
} from "@hay/plugin-sdk";
import { API_VERSION, apiBaseUrl, type Region } from "./connection.js";

export interface IntercomCredentials {
  accessToken: string;
  region: Region;
}

type Fetch = typeof fetch;
type Json = Record<string, unknown>;

/** Every conversation Hay.chat hands off carries this tag, so teams can build views and rules on it. */
export const HAY_HANDOFF_TAG = "hay_chat_handoff";

/** Each Intercom call gives up after this long, so a hung request cannot stall core's hand-off. */
const REQUEST_TIMEOUT_MS = 15000;

/** The Intercom web app per region (the API hosts are in connection.ts). */
const APP_HOSTS: Record<Region, string> = {
  us: "app.intercom.com",
  eu: "app.eu.intercom.com",
  au: "app.au.intercom.com",
};

/**
 * The conversation in the team's Intercom inbox, from the workspace id GET /me
 * returns (`app.id_code`); null when Intercom did not send it.
 * TODO(verify): the inbox path is from Intercom's community forum, not the API docs.
 */
export function conversationUrl(
  region: Region,
  appId: unknown,
  conversationId: string,
): string | null {
  if (typeof appId !== "string" || !appId) return null;
  return (
    `https://${APP_HOSTS[region]}/a/inbox/${encodeURIComponent(appId)}` +
    `/inbox/shared/all/conversation/${encodeURIComponent(conversationId)}`
  );
}

class IntercomError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function intercom(
  creds: IntercomCredentials,
  fetchImpl: Fetch,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<Json> {
  const response = await fetchImpl(`${apiBaseUrl(creds.region)}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      Accept: "application/json",
      "Intercom-Version": API_VERSION,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new IntercomError(response.status, errorMessages(text) || response.statusText);
  }
  const text = await response.text();
  return text ? (JSON.parse(text) as Json) : {};
}

/** The human messages of Intercom's `{ type: "error.list", errors: [{ code, message }] }`. */
function errorMessages(text: string): string {
  try {
    const parsed = JSON.parse(text) as { errors?: Array<{ message?: unknown }> };
    return (parsed.errors ?? [])
      .map((error) => error.message)
      .filter((message): message is string => typeof message === "string" && message !== "")
      .join(" — ");
  } catch {
    return "";
  }
}

function failure(error: unknown): {
  ok: false;
  code: "NOT_CONNECTED" | "INVALID_FIELDS" | "PROVIDER_ERROR";
  message: string;
} {
  if (error instanceof IntercomError) {
    if (error.status === 401) {
      return { ok: false, code: "NOT_CONNECTED", message: "Intercom rejected the access token" };
    }
    if (error.status === 403) {
      return {
        ok: false,
        code: "NOT_CONNECTED",
        message: `The Intercom connection lacks a permission: ${error.message}`,
      };
    }
    if (error.status === 400 || error.status === 404 || error.status === 422) {
      return {
        ok: false,
        code: "INVALID_FIELDS",
        message: `Intercom refused the hand-off: ${error.message}`,
      };
    }
    return { ok: false, code: "PROVIDER_ERROR", message: `Intercom answered ${error.status}` };
  }
  return { ok: false, code: "PROVIDER_ERROR", message: "Intercom could not be reached" };
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? (value as Json[]) : [];
}

/** The fields a merchant can prefill, from their workspace. */
export async function readTicketForm(
  creds: IntercomCredentials,
  fetchImpl: Fetch = fetch,
): Promise<TicketFormResponse> {
  try {
    const [teams, admins] = await Promise.all([
      intercom(creds, fetchImpl, "GET", "/teams"),
      intercom(creds, fetchImpl, "GET", "/admins"),
    ]);
    const fields: TicketFormField[] = [
      {
        key: "team_id",
        label: "Team",
        type: "select",
        options: list(teams.teams).map((team) => ({
          value: String(team.id),
          label: String(team.name),
        })),
      },
      {
        key: "admin_id",
        label: "Teammate",
        type: "select",
        description: "Assign to one teammate instead of the whole team.",
        options: list(admins.admins)
          .filter((admin) => admin.has_inbox_seat !== false)
          .map((admin) => ({ value: String(admin.id), label: String(admin.name) })),
      },
      {
        key: "tags",
        label: "Tags",
        type: "text",
        description: `Separated by commas. "${HAY_HANDOFF_TAG}" is always added.`,
      },
    ];
    return { ok: true, fields };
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

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The internal note for the team: summary, how to reach the customer, link, transcript. Pure. */
export function handoffNote(request: TicketCreateRequest): string {
  const { requester } = request;
  const reachBy = [
    requester.email ? `Email: ${requester.email}` : null,
    requester.phone ? `Phone: ${requester.phone}` : null,
  ].filter(Boolean);
  const text = [
    request.summary.trim(),
    reachBy.length ? `Customer: ${[requester.name, ...reachBy].filter(Boolean).join(" · ")}` : null,
    request.conversation.url ? `Conversation in Hay.chat: ${request.conversation.url}` : null,
    "--- Conversation ---",
    request.transcript.trim(),
  ]
    .filter(Boolean)
    .join("\n");
  // Notes accept HTML: one paragraph per line keeps the transcript readable.
  return text
    .split(/\r?\n/)
    .map((line) => `<p>${escapeHtml(line) || "<br>"}</p>`)
    .join("");
}

/** The best existing contact for the requester, or a new lead. */
async function requesterContact(
  creds: IntercomCredentials,
  fetchImpl: Fetch,
  requester: TicketCreateRequest["requester"],
): Promise<Json> {
  const email = requester.email?.trim().toLowerCase();
  const phone = requester.phone?.trim();
  const query = email
    ? { field: "email", operator: "=", value: email }
    : { field: "phone", operator: "=", value: phone };
  const found = list(
    (await intercom(creds, fetchImpl, "POST", "/contacts/search", { query })).data,
  ).sort((a, b) => (a.role === b.role ? 0 : a.role === "user" ? -1 : 1));
  if (found.length) return found[0];
  return intercom(creds, fetchImpl, "POST", "/contacts", {
    role: "lead",
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(requester.name ? { name: requester.name } : {}),
  });
}

/**
 * Hand the conversation to the team. Once the Intercom conversation exists the
 * hand-off has happened: a note, assignment or tag that fails afterwards is
 * reported to `onWarning`, not as a failure (a retry would open a duplicate).
 */
export async function createTicket(
  creds: IntercomCredentials,
  request: TicketCreateRequest,
  fetchImpl: Fetch = fetch,
  onWarning: (step: string, message: string) => void = () => {},
): Promise<TicketCreateResponse> {
  if (!request.requester.email?.trim() && !request.requester.phone?.trim()) {
    return {
      ok: false,
      code: "INVALID_FIELDS",
      message: "Intercom needs the customer's email or phone",
    };
  }
  let conversationId: string;
  let adminId: string;
  let appId: unknown;
  try {
    const [me, contact] = await Promise.all([
      intercom(creds, fetchImpl, "GET", "/me"),
      requesterContact(creds, fetchImpl, request.requester),
    ]);
    adminId = String(me.id);
    appId = (me.app as Json | null | undefined)?.id_code;
    const opened = await intercom(creds, fetchImpl, "POST", "/conversations", {
      from: { type: contact.role === "user" ? "user" : "lead", id: String(contact.id) },
      // The opening message reads as the customer's; the subject is in their language.
      body: request.subject.trim(),
    });
    if (!opened.conversation_id) {
      return {
        ok: false,
        code: "PROVIDER_ERROR",
        message: "Intercom did not return a conversation",
      };
    }
    conversationId = String(opened.conversation_id);
  } catch (error) {
    return failure(error);
  }

  const step = async (name: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      onWarning(name, error instanceof Error ? error.message : String(error));
    }
  };
  const path = `/conversations/${conversationId}`;
  const { fields } = request;

  await step("note", () =>
    intercom(creds, fetchImpl, "POST", `${path}/reply`, {
      message_type: "note",
      type: "admin",
      admin_id: adminId,
      body: handoffNote(request),
    }),
  );
  // Team first, then the teammate the merchant picked (if any).
  // TODO(verify): whether assigning a teammate after a team keeps the team assignee.
  for (const [key, type] of [
    ["team_id", "team"],
    ["admin_id", "admin"],
  ] as const) {
    const value = fields[key];
    if (!present(value)) continue;
    await step(`assign ${type}`, () =>
      intercom(creds, fetchImpl, "POST", `${path}/parts`, {
        message_type: "assignment",
        type,
        admin_id: adminId,
        assignee_id: String(value),
      }),
    );
  }
  await step("tags", async () => {
    for (const name of [...new Set([HAY_HANDOFF_TAG, ...splitTags(fields.tags)])]) {
      // POST /tags returns the existing tag for a known name (case-insensitive) or creates it.
      const tag = await intercom(creds, fetchImpl, "POST", "/tags", { name });
      await intercom(creds, fetchImpl, "POST", `${path}/tags`, {
        id: String(tag.id),
        admin_id: adminId,
      });
    }
  });

  const ticketUrl = conversationUrl(creds.region, appId, conversationId);
  return { ok: true, ticketId: conversationId, ...(ticketUrl ? { ticketUrl } : {}) };
}
