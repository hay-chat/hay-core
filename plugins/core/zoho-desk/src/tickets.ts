/**
 * Hand-off tickets (`tickets` capability): the prefill form read from the
 * merchant's Zoho Desk, and raising one ticket for a conversation the team
 * could not take. Core decides when; this file only talks to Zoho Desk.
 *
 * The ticket's description is the conversation (the customer's own words);
 * the summary written for the team goes in a private comment on the same
 * ticket. Zoho Desk needs a department on every ticket: the prefilled one,
 * else the department named in the plugin settings, else the portal's
 * default department, else its first enabled one.
 *
 * Docs: https://desk.zoho.com/DeskAPIDocument#Tickets#Tickets_Createaticket
 *       https://desk.zoho.com/DeskAPIDocument#TicketsComments#TicketsComments_Createticketcomment
 *       https://desk.zoho.com/DeskAPIDocument#Departments#Departments_Listingdepartments
 */

import type {
  TicketCreateRequest,
  TicketCreateResponse,
  TicketFieldValue,
  TicketFormField,
  TicketFormResponse,
} from "@hay/plugin-sdk";
import { desk, ZohoDeskError, type Connection, type Json } from "./connection.js";

type Fetch = typeof fetch;

/** Zoho Desk's system priorities and classifications (custom values exist too). */
const PRIORITIES = ["High", "Medium", "Low"];
const CLASSIFICATIONS = ["Question", "Problem", "Request"];

/** The portal has no enabled department to open a ticket in. */
class NoDepartmentError extends Error {}

function failure(error: unknown): {
  ok: false;
  code: "NOT_CONNECTED" | "INVALID_FIELDS" | "PROVIDER_ERROR";
  message: string;
} {
  if (error instanceof ZohoDeskError) {
    if (error.status === 401) {
      return { ok: false, code: "NOT_CONNECTED", message: "Zoho Desk rejected the connection" };
    }
    if (error.status === 400 || error.status === 422) {
      return {
        ok: false,
        code: "INVALID_FIELDS",
        message: `Zoho Desk refused the ticket: ${error.message}`,
      };
    }
    return { ok: false, code: "PROVIDER_ERROR", message: `Zoho Desk answered ${error.status}` };
  }
  if (error instanceof NoDepartmentError) {
    return { ok: false, code: "INVALID_FIELDS", message: error.message };
  }
  return { ok: false, code: "PROVIDER_ERROR", message: "Zoho Desk could not be reached" };
}

function list(value: unknown): Json[] {
  const data = (value as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? (data as Json[]) : [];
}

const norm = (value: unknown) => String(value ?? "").trim().toLowerCase();

async function enabledDepartments(connection: Connection, fetchImpl: Fetch): Promise<Json[]> {
  return list(
    await desk(connection, "GET", "/departments?isEnabled=true&limit=200", undefined, fetchImpl),
  );
}

/** The fields a merchant can prefill, from their portal. */
export async function readTicketForm(
  connection: Connection,
  fetchImpl: Fetch = fetch,
): Promise<TicketFormResponse> {
  try {
    const departments = await enabledDepartments(connection, fetchImpl);
    const fields: TicketFormField[] = [
      {
        key: "departmentId",
        label: "Department",
        type: "select",
        options: departments.map((dept) => ({ value: String(dept.id), label: String(dept.name) })),
      },
      {
        key: "priority",
        label: "Priority",
        type: "select",
        options: PRIORITIES.map((value) => ({ value, label: value })),
      },
      {
        key: "classification",
        label: "Classification",
        type: "select",
        options: CLASSIFICATIONS.map((value) => ({ value, label: value })),
      },
      {
        key: "category",
        label: "Category",
        type: "text",
        description: "Must be one of the categories set up in your Zoho Desk.",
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

/**
 * The department a hand-off goes to: the prefilled id, the department named in
 * the settings, the portal's default, or its first enabled department.
 */
export async function pickDepartment(
  connection: Connection,
  prefilled: TicketFieldValue | undefined,
  defaultName: string | undefined,
  fetchImpl: Fetch = fetch,
): Promise<string> {
  if (present(prefilled) && /^\d+$/.test(String(prefilled))) return String(prefilled);
  const departments = await enabledDepartments(connection, fetchImpl);
  const named = defaultName
    ? departments.find((dept) => norm(dept.name) === norm(defaultName))
    : undefined;
  const chosen = named ?? departments.find((dept) => dept.isDefault === true) ?? departments[0];
  if (!chosen) throw new NoDepartmentError("No enabled department in Zoho Desk to open the ticket in");
  return String(chosen.id);
}

/** "Ana Lima" → first "Ana", last "Lima". Zoho Desk needs a last name or an email on a new contact. */
export function contactFor(requester: TicketCreateRequest["requester"]): Json {
  const contact: Json = {};
  const name = requester.name?.trim();
  if (name) {
    const parts = name.split(/\s+/);
    if (parts.length > 1) contact.firstName = parts.slice(0, -1).join(" ");
    contact.lastName = parts[parts.length - 1];
  } else {
    contact.lastName = requester.email?.split("@")[0] || requester.phone || "Hay.chat customer";
  }
  if (requester.email) contact.email = requester.email;
  if (requester.phone) contact.phone = requester.phone;
  return contact;
}

/** The Zoho Desk ticket payload for a hand-off. Pure, so it is tested without the network. */
export function toZohoDeskTicket(request: TicketCreateRequest, departmentId: string): Json {
  const { fields, requester } = request;
  const ticket: Json = {
    subject: request.subject.trim().slice(0, 255) || "Conversation from Hay.chat",
    departmentId,
    description: (request.transcript.trim() || request.summary.trim()).slice(0, 65535),
    channel: "Chat",
    contact: contactFor(requester),
  };
  if (requester.email) ticket.email = requester.email;
  if (requester.phone) ticket.phone = requester.phone;
  if (present(fields.priority) && PRIORITIES.includes(String(fields.priority))) {
    ticket.priority = String(fields.priority);
  }
  if (present(fields.classification) && typeof fields.classification === "string") {
    ticket.classification = fields.classification;
  }
  if (present(fields.category) && typeof fields.category === "string") {
    ticket.category = fields.category.trim();
  }
  return ticket;
}

/** The private comment for the team: the summary, how to reach the customer, the Hay.chat link. */
export function handoffComment(request: TicketCreateRequest): string {
  const { requester } = request;
  const reachBy = [
    requester.email ? `Email: ${requester.email}` : null,
    requester.phone ? `Phone: ${requester.phone}` : null,
  ].filter(Boolean);
  return [
    request.summary.trim(),
    reachBy.length ? `Customer: ${[requester.name, ...reachBy].filter(Boolean).join(" · ")}` : null,
    request.conversation.url ? `Conversation in Hay.chat: ${request.conversation.url}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export async function createTicket(
  connection: Connection,
  request: TicketCreateRequest,
  options: {
    defaultDepartment?: string;
    onCommentFailed?: (ticketId: string, error: unknown) => void;
    fetchImpl?: Fetch;
  } = {},
): Promise<TicketCreateResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let created: Json | null;
  try {
    const departmentId = await pickDepartment(
      connection,
      request.fields.departmentId,
      options.defaultDepartment,
      fetchImpl,
    );
    created = (await desk(
      connection,
      "POST",
      "/tickets",
      toZohoDeskTicket(request, departmentId),
      fetchImpl,
    )) as Json | null;
  } catch (error) {
    return failure(error);
  }
  const id = created?.id;
  if (id === undefined || id === null) {
    return { ok: false, code: "PROVIDER_ERROR", message: "Zoho Desk did not return a ticket" };
  }
  // The ticket exists from here on: a failed comment must not make core raise a second one.
  await desk(
    connection,
    "POST",
    `/tickets/${id}/comments`,
    { content: handoffComment(request), isPublic: false, contentType: "plainText" },
    fetchImpl,
  ).catch((error: unknown) => options.onCommentFailed?.(String(id), error));
  const number = created?.ticketNumber;
  return {
    ok: true,
    ticketId: String(number ?? id),
    ...(typeof created?.webUrl === "string" ? { ticketUrl: created.webUrl } : {}),
  };
}
