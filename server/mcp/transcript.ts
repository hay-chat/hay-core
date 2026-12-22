/**
 * Conversations as compact text for an MCP client: one line per message, with
 * tool calls and the AI's confidence, so a model can read a long conversation
 * without paying for raw message JSON.
 */

export interface TranscriptMessage {
  id: string;
  type: string;
  content: string;
  created_at?: Date | string;
  sender?: string | null;
  metadata?: Record<string, unknown> | null;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function compactJson(value: unknown, max: number): string {
  return truncate(typeof value === "string" ? value : (JSON.stringify(value) ?? ""), max);
}

function clock(at: Date | string | undefined): string {
  if (!at) return "";
  const iso = at instanceof Date ? at.toISOString() : at;
  return iso.length >= 19 ? iso.slice(0, 19).replace("T", " ") : iso;
}

function botNotes(meta: Record<string, unknown>): string {
  const notes: string[] = [];
  if (typeof meta.confidence === "number") notes.push(`confidence ${meta.confidence.toFixed(2)}`);
  const documents = meta.documentsUsed as Array<{ title?: string }> | undefined;
  if (Array.isArray(documents) && documents.length > 0) {
    notes.push(
      `documents: ${documents
        .slice(0, 4)
        .map((document) => truncate(document.title ?? "?", 40))
        .join(", ")}`,
    );
  }
  if (meta.isHandoffMessage) notes.push("handoff");
  if (meta.blockReason) notes.push(`blocked: ${String(meta.blockReason)}`);
  return notes.length > 0 ? `  [${notes.join("; ")}]` : "";
}

export function formatMessage(message: TranscriptMessage, verbose = false): string {
  const meta = message.metadata ?? {};
  const max = verbose ? 20_000 : 1_500;
  const at = clock(message.created_at);

  switch (message.type) {
    case "Tool": {
      const io = verbose ? 20_000 : 300;
      const input = meta.toolInput !== undefined ? ` in=${compactJson(meta.toolInput, io)}` : "";
      const output =
        meta.toolOutput !== undefined ? ` out=${compactJson(meta.toolOutput, io)}` : "";
      const error = meta.toolErrorCode ? ` error=${String(meta.toolErrorCode)}` : "";
      return `${at} Tool ${text(meta.toolName) ?? "tool"} ${text(meta.toolStatus) ?? ""}${error}${input}${output}`.trimEnd();
    }
    case "Document":
      return `${at} Document used: ${text(meta.documentTitle) ?? truncate(message.content, 120)}`;
    case "Playbook":
      return `${at} Playbook started: ${text(meta.playbookTitle) ?? truncate(message.content, 120)}`;
    case "System":
      return verbose
        ? `${at} System: ${message.content}`
        : `${at} System: ${truncate(message.content.replace(/\s+/g, " ").trim(), 160)}`;
    case "BotAgent":
      return `${at} AI: ${truncate(message.content, max)}${botNotes(meta)}`;
    case "HumanAgent":
      return `${at} Teammate${message.sender ? ` (${message.sender})` : ""}: ${truncate(message.content, max)}`;
    default:
      return `${at} ${message.type}: ${truncate(message.content, max)}`;
  }
}

export function formatTranscript(messages: TranscriptMessage[], verbose = false): string {
  return messages.map((message) => formatMessage(message, verbose)).join("\n");
}
