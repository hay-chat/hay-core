/**
 * Hand-off tickets (`tickets` capability): the prefill form read from the
 * merchant's Freshdesk account, and raising one ticket for a conversation the
 * team could not take. Core decides when; this file only talks to Freshdesk.
 *
 * The ticket's description is a short neutral line (the requester sees it in
 * the portal and in Freshdesk's emails); the summary and the transcript go in
 * a private note on the same ticket, for the team only (as the Zendesk plugin
 * does with its internal comment).
 *
 * Docs: https://developers.freshdesk.com/api/#create_ticket,
 *       https://developers.freshdesk.com/api/#add_note_to_a_ticket,
 *       https://developers.freshdesk.com/api/#list_all_ticket_fields,
 *       https://developers.freshdesk.com/api/#list_all_groups
 */

import type {
  TicketCreateRequest,
  TicketCreateResponse,
  TicketFieldValue,
  TicketFormField,
  TicketFormResponse,
} from "@hay/plugin-sdk";
import { freshdesk, FreshdeskError, type FreshdeskCredentials, type Json } from "./freshdesk.js";

type Fetch = typeof fetch;

/** Every ticket Hay.chat raises carries this tag, so the team can build views and automations on it. */
export const HAY_TICKET_TAG = "hay_chat_handoff";

/** Fixed Freshdesk values (https://developers.freshdesk.com/api/#ticket_properties). */
const STATUS_OPEN = 2;
const SOURCE_CHAT = 7;
const PRIORITIES: Record<string, string> = {
  "1": "Low",
  "2": "Medium",
  "3": "High",
  "4": "Urgent",
};

/** Custom ticket field types the form can offer; the rest (date, nested, lookup) are skipped. */
const CUSTOM_FIELD_TYPES: Record<string, TicketFormField["type"]> = {
  custom_dropdown: "select",
  custom_checkbox: "checkbox",
  custom_number: "number",
  custom_decimal: "number",
  custom_text: "text",
  custom_paragraph: "text",
};

const CUSTOM_PREFIX = "custom_";

/** The customer-visible description; everything written for the team is in the private note. */
export const HANDOFF_DESCRIPTION =
  "We received your request from our chat. Our team will reply here.";

/** The ticket in the agent's Freshdesk (the /a/ agent portal). */
export function ticketUrl(creds: FreshdeskCredentials, id: unknown): string {
  return `https://${creds.subdomain}.freshdesk.com/a/tickets/${String(id)}`;
}

function failure(error: unknown): {
  ok: false;
  code: "NOT_CONNECTED" | "INVALID_FIELDS" | "PROVIDER_ERROR";
  message: string;
} {
  if (error instanceof FreshdeskError) {
    if (error.status === 401 || error.status === 403) {
      return { ok: false, code: "NOT_CONNECTED", message: "Freshdesk rejected the API key" };
    }
    if (error.status === 400) {
      return {
        ok: false,
        code: "INVALID_FIELDS",
        message: `Freshdesk refused the ticket: ${error.message}`,
      };
    }
    return { ok: false, code: "PROVIDER_ERROR", message: `Freshdesk answered ${error.status}` };
  }
  return { ok: false, code: "PROVIDER_ERROR", message: "Freshdesk could not be reached" };
}

function list(value: unknown): Json[] {
  return Array.isArray(value) ? (value as Json[]) : [];
}

function choicesOf(field: Json): string[] {
  return Array.isArray(field.choices) ? field.choices.map(String) : [];
}

/** The fields a merchant can prefill, from their account. */
export async function readTicketForm(
  creds: FreshdeskCredentials,
  fetchImpl: Fetch = fetch,
): Promise<TicketFormResponse> {
  try {
    const [groups, ticketFields] = await Promise.all([
      freshdesk(creds, "GET", "/groups?per_page=100", undefined, fetchImpl),
      freshdesk(creds, "GET", "/ticket_fields", undefined, fetchImpl),
    ]);
    const fieldList = list(ticketFields);
    const typeField = fieldList.find((field) => field.type === "default_ticket_type");

    const fields: TicketFormField[] = [
      {
        key: "group_id",
        label: "Group",
        type: "select",
        options: list(groups).map((group) => ({
          value: String(group.id),
          label: String(group.name),
        })),
      },
      {
        key: "priority",
        label: "Priority",
        type: "select",
        options: Object.entries(PRIORITIES).map(([value, label]) => ({ value, label })),
      },
    ];
    if (typeField && choicesOf(typeField).length) {
      fields.push({
        key: "type",
        label: "Type",
        type: "select",
        options: choicesOf(typeField).map((choice) => ({ value: choice, label: choice })),
      });
    }
    fields.push({
      key: "tags",
      label: "Tags",
      type: "text",
      description: `Separated by spaces or commas. "${HAY_TICKET_TAG}" is always added.`,
    });

    for (const field of fieldList) {
      const type = CUSTOM_FIELD_TYPES[String(field.type)];
      if (!type || typeof field.name !== "string") continue;
      fields.push({
        key: `${CUSTOM_PREFIX}${field.name}`,
        label: String(field.label ?? field.name),
        type,
        ...(type === "select"
          ? { options: choicesOf(field).map((choice) => ({ value: choice, label: choice })) }
          : {}),
        ...(typeof field.description === "string" && field.description
          ? { description: field.description }
          : {}),
      });
    }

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
  const raw = Array.isArray(value) ? value : String(value).split(/[\s,]+/);
  return raw.map((tag) => tag.trim().toLowerCase()).filter(Boolean);
}

function numeric(value: TicketFieldValue): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** Text → the HTML Freshdesk expects in `description` and note `body`. */
export function toHtml(text: string): string {
  return text
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, "<br>");
}

/** The Freshdesk ticket payload for a hand-off. Pure, so it is tested without the network. */
export function toFreshdeskTicket(request: TicketCreateRequest): Json {
  const { fields, requester } = request;

  const ticket: Json = {
    subject: request.subject.trim().slice(0, 255),
    description: toHtml(HANDOFF_DESCRIPTION),
    status: STATUS_OPEN,
    priority: 2,
    source: SOURCE_CHAT,
    tags: [...new Set([HAY_TICKET_TAG, ...splitTags(fields.tags)])],
  };
  if (requester.email) ticket.email = requester.email;
  if (requester.phone) ticket.phone = requester.phone;
  // Freshdesk needs a name when the requester has a phone and no email.
  if (requester.name || !requester.email) {
    ticket.name = requester.name || requester.phone || "Hay.chat customer";
  }

  const priority = present(fields.priority) ? numeric(fields.priority) : undefined;
  if (priority !== undefined && PRIORITIES[String(priority)]) ticket.priority = priority;
  const groupId = present(fields.group_id) ? numeric(fields.group_id) : undefined;
  if (groupId !== undefined) ticket.group_id = groupId;
  if (present(fields.type) && typeof fields.type === "string") ticket.type = fields.type;

  const customFields: Json = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!key.startsWith(CUSTOM_PREFIX) || !present(value)) continue;
    customFields[key.slice(CUSTOM_PREFIX.length)] = value;
  }
  if (Object.keys(customFields).length) ticket.custom_fields = customFields;

  return ticket;
}

/** The private note for the team: the summary, how to reach the customer, the Hay.chat link, the transcript. */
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

export async function createTicket(
  creds: FreshdeskCredentials,
  request: TicketCreateRequest,
  onNoteFailed: (ticketId: string, error: unknown) => void = () => {},
  fetchImpl: Fetch = fetch,
): Promise<TicketCreateResponse> {
  let id: unknown;
  try {
    const created = (await freshdesk(
      creds,
      "POST",
      "/tickets",
      toFreshdeskTicket(request),
      fetchImpl,
    )) as Json | null;
    id = created?.id;
  } catch (error) {
    return failure(error);
  }
  if (id === undefined || id === null) {
    return { ok: false, code: "PROVIDER_ERROR", message: "Freshdesk did not return a ticket" };
  }
  // The ticket exists from here on: a failed note must not make core raise a second one.
  await freshdesk(
    creds,
    "POST",
    `/tickets/${id}/notes`,
    { body: handoffNote(request), private: true },
    fetchImpl,
  ).catch((error: unknown) => onNoteFailed(String(id), error));
  return { ok: true, ticketId: String(id), ticketUrl: ticketUrl(creds, id) };
}
