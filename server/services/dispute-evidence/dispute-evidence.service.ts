/**
 * DisputeEvidenceService (D2-3): loads one or more conversations of an
 * organization and renders the dispute evidence PDF.
 *
 * - Customer-visible messages only, action results as sentences, receipts,
 *   hand-offs, policy excerpts (see timeline.ts).
 * - Image attachments are read through storageService (media is private),
 *   only when the upload belongs to the same organization, and embedded.
 *   Files a channel only linked to (a URL, no Hay upload) are fetched with
 *   the SSRF-safe fetch, bounded in size, time and count (G5).
 * - The PDF is kept under 4 MB: images are downscaled step by step, and as a
 *   last resort left out with a note (they stay in the ZIP, D2-5).
 * - Uses whatever data the org's retention setting still keeps (no hold).
 * - Card networks read evidence in English: a message written in another
 *   language keeps its original verbatim, with a labelled English translation
 *   under it (stored `translations.en`, else translated now and stored). It
 *   is text inside the same PDF, so the file (what platforms accept, D2-5)
 *   grows by a few KB; the page cap still cuts the timeline with a note. A
 *   failed translation leaves the originals alone rather than block the pack.
 */
import sharp from "sharp";
import { In, IsNull } from "typeorm";
import { AppDataSource } from "@server/database/data-source";
import { Conversation } from "@server/database/entities/conversation.entity";
import { Message, type MessageAttachment } from "@server/database/entities/message.entity";
import { ActionLog } from "@server/database/entities/action-log.entity";
import { ConversationTakeoverEvent } from "@server/database/entities/conversation-takeover-event.entity";
import { Document } from "@server/entities/document.entity";
import { User } from "@server/entities/user.entity";
import { organizationRepository } from "@server/repositories/organization.repository";
import { storageService } from "@server/services/storage.service";
import { getApiUrl } from "@server/config/env";
import { fetchPublicFile } from "@server/utils/fetch-public-file";
import { createLogger } from "@server/lib/logger";
import { isSimulationConversation } from "@server/services/simulation/simulation-kind";
import { safeTimeZone } from "@server/utils/zoned-datetime";
import { normalizeLanguage } from "@server/types/language.types";
import { translationService } from "@server/services/translation.service";
import { evidenceLocale, type EvidenceLocale, type EvidenceTemplate } from "./copy";
import {
  buildTimeline,
  evidenceAuthor,
  policyExcerpt,
  type PolicyUse,
  type SourceTakeover,
} from "./timeline";
import {
  isImageAttachment,
  renderEvidencePdf,
  type EvidenceDocument,
  type PolicyExcerpt,
  type PreparedImage,
} from "./pdf-renderer";

const logger = createLogger("dispute-evidence");

/** Shopify's dispute upload cap (Stripe allows 4.5 MB combined). */
export const EVIDENCE_PDF_MAX_BYTES = 4 * 1024 * 1024;

/** Image passes tried in order until the PDF fits; null = leave images out. */
const IMAGE_PASSES: Array<{ maxPx: number; quality: number } | null> = [
  { maxPx: 1400, quality: 72 },
  { maxPx: 900, quality: 60 },
  { maxPx: 600, quality: 45 },
  null,
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Remote attachments (a channel's URL, no Hay upload): per-file cap, timeout and count. */
export const REMOTE_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
const REMOTE_ATTACHMENT_TIMEOUT_MS = 10_000;
export const REMOTE_ATTACHMENT_MAX_FILES = 20;

export interface EvidenceOrder {
  label: string;
  platform: string | null;
  total: string | null;
  placedAt: string | null;
}

export interface EvidenceRequest {
  organizationId: string;
  conversationIds: string[];
  template: EvidenceTemplate;
  order?: EvidenceOrder | null;
  /** Size cap for the image passes; defaults to EVIDENCE_PDF_MAX_BYTES. */
  maxBytes?: number;
}

export interface StoredAttachment {
  conversationId: string;
  attachment: MessageAttachment;
  buffer: Buffer;
  mimeType: string;
}

export interface EvidenceResult {
  pdf: Buffer;
  locale: EvidenceLocale;
  /** True when the PDF still exceeds the cap with every image left out. */
  overCap: boolean;
  imagesOmitted: boolean;
  /** Attachment files still in storage, for the ZIP. */
  attachments: StoredAttachment[];
  conversationIds: string[];
  storeName: string;
  generatedAt: Date;
}

export class DisputeEvidenceService {
  async render(request: EvidenceRequest): Promise<EvidenceResult> {
    const { organizationId } = request;
    const organization = await organizationRepository.findById(organizationId);
    if (!organization) throw new Error("Organization not found");

    const found = request.conversationIds.length
      ? await AppDataSource.getRepository(Conversation).find({
          where: {
            id: In(request.conversationIds),
            organization_id: organizationId,
            deleted_at: IsNull(),
          },
          relations: { customer: true },
          order: { created_at: "ASC" },
        })
      : [];
    // Simulated replies were never sent to the customer; they are not evidence.
    const conversations = found.filter((c) => !isSimulationConversation(c.metadata));
    const ids = conversations.map((c) => c.id);
    const [messages, actionLogs, takeovers] = ids.length
      ? await Promise.all([
          AppDataSource.getRepository(Message).find({
            where: { conversation_id: In(ids) },
            order: { created_at: "ASC" },
          }),
          AppDataSource.getRepository(ActionLog).find({
            where: { conversation_id: In(ids), organization_id: organizationId },
            order: { created_at: "ASC" },
          }),
          this.loadTakeovers(organizationId, ids),
        ])
      : [[], [], []];

    const byConversation = new Map<string, Message[]>();
    for (const message of messages) {
      const list = byConversation.get(message.conversation_id) ?? [];
      list.push(message);
      byConversation.set(message.conversation_id, list);
    }

    const english = await this.englishTranslations(
      organizationId,
      conversations,
      byConversation,
      organization.defaultLanguage,
    );

    const locale = evidenceLocale(
      conversations.find((c) => c.language)?.language ?? organization.defaultLanguage,
    );
    const timeZone = safeTimeZone(organization.timezone);
    const timeline = buildTimeline({
      conversations: conversations.map((c) => ({
        id: c.id,
        channel: c.channel,
        created_at: c.created_at,
        messages: (byConversation.get(c.id) ?? []).map((message) => ({
          ...message,
          englishTranslation: english.get(message.id) ?? null,
        })),
      })),
      actionLogs,
      takeovers,
      template: request.template,
      locale,
      timeZone,
    });

    const customer = conversations.find((c) => c.customer)?.customer ?? null;
    const attachments = await this.loadAttachments(organizationId, timeline.entries);
    const policyExcerpts = await this.loadPolicyExcerpts(organizationId, timeline.policies);
    const generatedAt = new Date();
    const base: Omit<EvidenceDocument, "images"> = {
      locale,
      timeZone,
      generatedAt,
      template: request.template,
      storeName: organization.name,
      order: request.order ?? null,
      customer: customer
        ? { name: customer.name, email: customer.email, phone: customer.phone }
        : null,
      conversations: conversations.map((c) => ({
        id: c.id,
        channel: c.channel,
        created_at: c.created_at,
      })),
      timeline,
      policyExcerpts,
    };

    const maxBytes = request.maxBytes ?? EVIDENCE_PDF_MAX_BYTES;
    const images = attachments.filter((a) => isImageAttachment(a.attachment));
    let pdf: Buffer | null = null;
    let imagesOmitted = false;
    for (const pass of IMAGE_PASSES) {
      const prepared = await this.prepareImages(images, pass);
      pdf = await renderEvidencePdf({ ...base, images: prepared });
      imagesOmitted = pass === null && images.length > 0;
      if (pdf.length <= maxBytes) break;
      // No images to shrink: further passes cannot help.
      if (images.length === 0) break;
    }

    return {
      pdf: pdf!,
      locale,
      overCap: pdf!.length > maxBytes,
      imagesOmitted,
      attachments,
      conversationIds: ids,
      storeName: organization.name,
      generatedAt,
    };
  }

  /**
   * English text of every evidence message written in another language, by
   * message id. A message's language is its detected one, else its
   * conversation's, else the store's default.
   */
  private async englishTranslations(
    organizationId: string,
    conversations: Conversation[],
    byConversation: Map<string, Message[]>,
    defaultLanguage: string | null,
  ): Promise<Map<string, string>> {
    const english = new Map<string, string>();
    const missing: Message[] = [];
    for (const conversation of conversations) {
      const fallback =
        normalizeLanguage(conversation.language) ?? normalizeLanguage(defaultLanguage);
      for (const message of byConversation.get(conversation.id) ?? []) {
        if (!evidenceAuthor(message) || !message.content?.trim()) continue;
        if ((normalizeLanguage(message.detectedLanguage) ?? fallback) === "en") continue;
        const stored = message.translations?.en;
        if (stored) english.set(message.id, stored);
        else missing.push(message);
      }
    }
    if (missing.length === 0) return english;

    try {
      const translated = await translationService.translateTexts({
        organizationId,
        items: missing.map((message) => ({ id: message.id, text: message.content })),
        targetLanguage: "en",
      });
      await Promise.all(
        missing.map((message) => {
          const result = translated.get(message.id)!;
          english.set(message.id, result.text);
          return translationService.saveMessageTranslation({
            messageId: message.id,
            language: "en",
            text: result.text,
            detectedLanguage: result.sourceLanguage,
          });
        }),
      );
    } catch (err) {
      logger.warn(
        { err, organizationId, messages: missing.length },
        "English translation for dispute evidence failed; originals only",
      );
    }
    return english;
  }

  private async loadTakeovers(organizationId: string, ids: string[]): Promise<SourceTakeover[]> {
    const events = await AppDataSource.getRepository(ConversationTakeoverEvent).find({
      where: { conversation_id: In(ids), organization_id: organizationId },
      order: { started_at: "ASC" },
    });
    const userIds = [...new Set(events.map((e) => e.user_id))];
    const users = userIds.length
      ? await AppDataSource.getRepository(User).find({
          where: { id: In(userIds) },
          select: { id: true, firstName: true },
        })
      : [];
    const firstNames = new Map(users.map((u) => [u.id, u.firstName ?? null]));
    return events.map((e) => ({
      conversation_id: e.conversation_id,
      started_at: e.started_at,
      ended_at: e.ended_at,
      // First name only: enough to show a person stepped in.
      userName: firstNames.get(e.user_id) ?? null,
    }));
  }

  /**
   * Attachment files for the PDF and ZIP: a Hay upload is read through
   * storageService when it belongs to this org; an attachment that is only a
   * link on another host (e.g. a channel's media URL) is downloaded with
   * fetchPublicFile. A Hay upload that is gone (retention) is never fetched
   * back through its old link.
   */
  private async loadAttachments(
    organizationId: string,
    entries: ReturnType<typeof buildTimeline>["entries"],
  ): Promise<StoredAttachment[]> {
    const stored: StoredAttachment[] = [];
    const seen = new Set<string>();
    let remoteFetches = 0;
    for (const entry of entries) {
      if (entry.kind !== "message") continue;
      for (const attachment of entry.attachments) {
        const key = attachment?.id || attachment?.url;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (attachment.id && UUID.test(attachment.id)) {
          const file = await this.readUpload(organizationId, attachment.id);
          if (file === "other_org") continue;
          if (file) {
            stored.push({ conversationId: entry.conversationId, attachment, ...file });
            continue;
          }
        }
        if (!isRemoteUrl(attachment.url) || remoteFetches >= REMOTE_ATTACHMENT_MAX_FILES) continue;
        remoteFetches++;
        try {
          const { buffer, mimeType } = await fetchPublicFile(attachment.url, {
            maxBytes: REMOTE_ATTACHMENT_MAX_BYTES,
            timeoutMs: REMOTE_ATTACHMENT_TIMEOUT_MS,
          });
          stored.push({
            conversationId: entry.conversationId,
            attachment,
            buffer,
            mimeType: mimeType === "application/octet-stream" ? attachment.type : mimeType,
          });
        } catch (err) {
          logger.debug(
            { reason: err instanceof Error ? err.message : String(err) },
            "Remote attachment could not be fetched",
          );
        }
      }
    }
    return stored;
  }

  /** A stored upload of this org; null when it is gone, "other_org" when it is not ours. */
  private async readUpload(
    organizationId: string,
    uploadId: string,
  ): Promise<{ buffer: Buffer; mimeType: string } | "other_org" | null> {
    try {
      const { buffer, upload } = await storageService.download(uploadId, {
        requireScanCleared: true,
      });
      if (upload.organizationId !== organizationId) return "other_org";
      return { buffer, mimeType: upload.mimeType };
    } catch (err) {
      logger.debug({ err, attachmentId: uploadId }, "Attachment no longer stored");
      return null;
    }
  }

  private async prepareImages(
    images: StoredAttachment[],
    pass: { maxPx: number; quality: number } | null,
  ): Promise<Map<string, PreparedImage>> {
    const prepared = new Map<string, PreparedImage>();
    for (const image of images) {
      if (!pass) {
        prepared.set(image.attachment.id, { kind: "omitted" });
        continue;
      }
      try {
        const buffer = await sharp(image.buffer, { failOn: "none" })
          .rotate()
          .resize({
            width: pass.maxPx,
            height: pass.maxPx,
            fit: "inside",
            withoutEnlargement: true,
          })
          .flatten({ background: "#ffffff" })
          .jpeg({ quality: pass.quality })
          .toBuffer();
        prepared.set(image.attachment.id, { kind: "image", buffer });
      } catch (err) {
        logger.debug({ err, attachmentId: image.attachment.id }, "Could not prepare image");
        prepared.set(image.attachment.id, { kind: "unavailable" });
      }
    }
    return prepared;
  }

  /**
   * The policy text in force when the AI first used it (recorded on the reply,
   * G5). Replies from before that was recorded fall back to the document as
   * stored today, marked `current` so the PDF says so.
   */
  private async loadPolicyExcerpts(
    organizationId: string,
    policies: PolicyUse[],
  ): Promise<Map<string, PolicyExcerpt>> {
    const excerpts = new Map<string, PolicyExcerpt>();
    for (const policy of policies) {
      if (policy.excerpt) excerpts.set(policy.documentId, { text: policy.excerpt, current: false });
    }
    const ids = policies
      .map((p) => p.documentId)
      .filter((id) => !excerpts.has(id) && UUID.test(id));
    if (ids.length === 0) return excerpts;
    const documents = await AppDataSource.getRepository(Document).find({
      where: { id: In(ids), organizationId },
      select: { id: true, content: true, description: true },
    });
    for (const d of documents) {
      const text = policyExcerpt(d.content || d.description);
      if (text) excerpts.set(d.id, { text, current: true });
    }
    return excerpts;
  }
}

export const disputeEvidenceService = new DisputeEvidenceService();

/** An http(s) link on another host than this API (an old Hay media link is never re-fetched). */
function isRemoteUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return parsed.origin !== new URL(getApiUrl()).origin;
  } catch {
    return false;
  }
}
