/**
 * Files the customer sent, handed to the plugin tools that ask for them.
 *
 * A tool marks an input property with `"x-hay-attachments": true`. When the
 * tool runs, core fills that property with the files the CUSTOMER sent in this
 * conversation, as `{ id, name, type, size, url }[]` where `url` is a signed,
 * short-lived link (`/v1/media/:id?expires=&sig=`). It works like
 * `x-hay-secret`: core's value always replaces whatever the model sent, so the
 * model can never name a file or invent a URL, and only marked properties are
 * touched.
 *
 * The signed URLs are bearer links, so they exist only in the call to the tool:
 * the model never sees the property (see `forPlanner`), its own value for it is
 * dropped before the call is stored or logged (`dropCoreFilledArguments`), and
 * the tool's result or error is scrubbed of any signature it echoes back
 * (`scrubSignedMediaUrls`).
 *
 * @module services/core/tool-attachments
 */

import { In } from "typeorm";
import { Upload } from "@server/entities/upload.entity";
import { MessageType } from "@server/database/entities/message.entity";
import type { Message, MessageAttachment } from "@server/database/entities/message.entity";
import { signMediaUrl, stripMediaSignatures } from "@server/services/media-url.service";
import { CONVERSATION_MEDIA_FOLDER } from "@server/services/storage.service";
import { attachmentProperties, type Schema } from "./core-filled-args";

/** Most files handed to one call; the newest win. A bug report needs a few, not the whole chat. */
export const MAX_TOOL_ATTACHMENTS = 5;

/**
 * Lifetime of the signed links. The tool uses them during the call (download,
 * or pass to the customer's API, which fetches them on receipt). One hour
 * covers a slow tracker or a retry; the links are bearer tokens, so they stay
 * much shorter than the 7 days of a handoff email. A tool that needs the file
 * later must keep its own copy.
 */
export const TOOL_ATTACHMENT_URL_TTL_SECONDS = 60 * 60;

export interface ToolAttachment {
  id: string;
  name: string;
  type: string;
  size: number;
  url: string;
}

interface ConversationFiles {
  id: string;
  organization_id: string;
  getMessages(): Promise<Message[]>;
}

/** Never hand over withheld images (D8-12), files not yet analysed or scanned clean (D8-4). */
function shareable(attachment: MessageAttachment): boolean {
  const { analysis } = attachment;
  if (
    analysis &&
    (analysis.withheld || analysis.status === "pending" || analysis.status === "failed")
  ) {
    return false;
  }
  return attachment.scan === undefined || attachment.scan === "clean";
}

const HELD_SCAN_STATUSES = new Set(["pending", "infected", "error"]);

/**
 * The newest files the customer sent in this conversation that may leave Hay,
 * with signed links. Only files stored in Hay for this conversation and
 * organization qualify: the upload row must belong to both.
 */
export async function customerFilesFor(
  conversation: ConversationFiles,
  now = Date.now(),
): Promise<ToolAttachment[]> {
  const messages = await conversation.getMessages();
  const candidates = new Map<string, MessageAttachment>();
  for (const message of messages) {
    if (message.type !== MessageType.CUSTOMER) continue;
    for (const attachment of message.attachments ?? []) {
      if (attachment.id && shareable(attachment)) candidates.set(attachment.id, attachment);
    }
  }
  if (candidates.size === 0) return [];

  const stored = await Upload.find({
    select: { id: true, scanStatus: true },
    where: {
      id: In([...candidates.keys()]),
      organizationId: conversation.organization_id,
      conversationId: conversation.id,
      folder: CONVERSATION_MEDIA_FOLDER,
    },
  });
  const usable = new Set(
    stored.filter((upload) => !HELD_SCAN_STATUSES.has(upload.scanStatus ?? "")).map((u) => u.id),
  );

  // `candidates` keeps message order, oldest first: the newest are the last.
  return [...candidates.values()]
    .filter((attachment) => usable.has(attachment.id))
    .slice(-MAX_TOOL_ATTACHMENTS)
    .reverse()
    .map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      type: attachment.type,
      size: attachment.size,
      url: signMediaUrl(attachment.id, TOOL_ATTACHMENT_URL_TTL_SECONDS, now),
    }));
}

/**
 * Fill the marked properties of `args` (a copy is returned) with the
 * customer's files, an empty array when there are none. Returns `args`
 * untouched when the schema marks nothing.
 */
export async function injectToolAttachments(
  conversation: ConversationFiles,
  args: Record<string, unknown>,
  schema: Schema | null | undefined,
): Promise<Record<string, unknown>> {
  const names = attachmentProperties(schema);
  if (names.length === 0) return args;
  const files = await customerFilesFor(conversation);
  const filled = { ...args };
  for (const name of names) filled[name] = files;
  return filled;
}

/** A tool result with every signed media URL turned back into its unsigned form. */
export function scrubSignedMediaUrls<T>(result: T): T {
  if (result === null || result === undefined) return result;
  try {
    return JSON.parse(stripMediaSignatures(JSON.stringify(result))) as T;
  } catch {
    return result;
  }
}
