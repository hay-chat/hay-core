<template>
  <!-- A team member joined or left: a centred line, as the shopper sees it -->
  <div v-if="agentNoticeText" class="flex justify-center py-1">
    <span
      class="inline-flex items-center px-3 py-1 bg-background-tertiary rounded-full text-sm text-neutral-muted text-center"
    >
      {{ agentNoticeText }}
    </span>
  </div>
  <div
    v-else
    :class="[
      'chat-message',
      `chat-message--${message.type}`,
      {
        'chat-message--inverted': inverted,
        'chat-message--has-error': message.metadata?.toolStatus === 'ERROR',
        'chat-message--pending': message.deliveryState === 'pending',
        'chat-message--failed': message.deliveryState === 'failed',
      },
      '',
    ]"
  >
    <div
      v-if="message.type !== 'System'"
      :class="['chat-message__avatar', { 'chat-message__avatar--empty': isAvatarEmpty }]"
    >
      <img v-if="avatarImageUrl" :src="avatarImageUrl" class="chat-message__avatar-image" alt="" />
      <component :is="avatarIcon" v-else-if="avatarIcon" class="chat-message__avatar-icon" />
    </div>
    <div class="chat-message__content">
      <div
        v-if="showsHeader && ((isQueued && showApproval) || message.metadata?.isPlaybook)"
        class="chat-message__header"
      >
        <div v-if="isQueued && showApproval" class="mb-2 flex-1">
          <Badge variant="outline" class="text-xs">
            <Clock class="h-3 w-3 mr-1" />
            {{ t("conversations.draftApproval.queued") }}
          </Badge>
        </div>

        <div v-if="message.metadata?.isPlaybook" class="chat-message__playbook-badge">
          <Badge variant="outline" class="text-xs">
            <Zap class="h-2 w-2 mr-1" />
            Playbook
          </Badge>
        </div>
      </div>
      <!-- Segmented layout: one bubble per image (text runs become bubbles too) -->
      <template v-if="isSegmented">
        <div
          v-for="(segment, segmentIndex) in contentSegments"
          :key="segmentIndex"
          :class="[
            'chat-message__bubble',
            {
              'chat-message__bubble--image': isImageSegment(segment),
              'chat-message__bubble--pending': message.deliveryState === 'pending',
              'chat-message__bubble--failed': message.deliveryState === 'failed',
            },
          ]"
        >
          <div class="chat-message__text" v-html="renderMarkdown(segment)" />
        </div>
      </template>
      <div
        v-else-if="!hidesMediaPlaceholder"
        :class="[
          'chat-message__bubble',
          {
            'chat-message__bubble--needs-approval': message.status === MessageStatus.PENDING,
            'chat-message__bubble--collapsed': isCollapsibleVariant && isSystemCollapsed,
            'chat-message__bubble--expanded':
              isCollapsibleVariant && !isSystemCollapsed && isSystemExpandable,
            'chat-message__bubble--pending': message.deliveryState === 'pending',
            'chat-message__bubble--failed': message.deliveryState === 'failed',
          },
        ]"
      >
        <div v-if="message.type === 'Playbook'">
          <div class="chat-message__document-title font-bold">
            <ListVideo class="mr-2 h-4 w-4 inline" /> Agent is now following a playbook
          </div>
          <a
            class="chat-message__document-title text-xs opacity-70 mt-2"
            :href="`/playbooks/${message.metadata?.playbookId}`"
          >
            {{ message.metadata?.playbookTitle }}
          </a>
        </div>
        <div v-else-if="message.type === 'Document'">
          <div class="chat-message__document-title font-bold">
            <FileSearch class="mr-2 h-4 w-4 inline" /> Agent is using a document to provide the
            answer
          </div>
          <a
            class="chat-message__document-title text-xs opacity-70 mt-2"
            :href="`/documents/${message.metadata?.documentId}`"
          >
            {{ message.metadata?.documentTitle }}
          </a>
        </div>
        <div v-else-if="message.type === 'Tool'">
          <ToolExecutionViewer
            :tool-name="message.metadata?.toolName"
            :tool-input="message.metadata?.toolInput"
            :tool-output="message.metadata?.toolOutput"
            :tool-status="message.metadata?.toolStatus"
            :latency="message.metadata?.toolLatencyMs"
            :executed-at="message.metadata?.toolExecutedAt"
            :tool-error-code="message.metadata?.toolErrorCode"
          />
          <PendingActionCard
            v-if="
              message.metadata?.toolStatus === 'PENDING_APPROVAL' &&
              message.metadata?.pendingActionId
            "
            :pending-action-id="message.metadata.pendingActionId"
            :conversation-id="message.conversation_id"
          />
        </div>
        <div v-else-if="message.type === 'ProductRecommendation'">
          <ProductRecommendationCard
            :products="message.metadata?.productRecommendation?.products || []"
            :query="message.metadata?.productRecommendation?.query"
          />
        </div>
        <div v-else-if="message.type === 'System'">
          <div class="chat-message__system-title font-bold">
            <BrainCircuit class="mr-2 h-4 w-4 inline" /> Agent is following system instructions
          </div>
          <div
            ref="systemMessageRef"
            class="chat-message__system-content chat-message__text"
            v-html="markdownToHtml(message.content, { allowImages: false })"
          />
        </div>
        <div v-else>
          <!-- Show original message if it was replaced by fallback -->
          <div v-if="message.metadata?.originalMessage" class="confidence-fallback-viewer">
            <div class="confidence-fallback-header" @click="toggleOriginalMessage">
              <div class="confidence-fallback-header__left">
                <AlertCircle class="h-4 w-4" />
                <span class="font-bold">Low Confidence Response (Replaced with Fallback)</span>
              </div>
              <div class="confidence-fallback-header__right">
                <ChevronDown v-if="!showOriginalMessage" class="h-3 w-3" />
                <ChevronUp v-else class="h-3 w-3" />
              </div>
            </div>
            <div v-show="showOriginalMessage" class="confidence-fallback-content">
              <div class="confidence-fallback-section">
                <div class="confidence-fallback-section__label">Original AI Response</div>
                <div
                  class="confidence-fallback-section__text"
                  v-html="markdownToHtml(message.metadata.originalMessage, { allowImages: false })"
                />
              </div>
              <div class="confidence-fallback-section">
                <div class="confidence-fallback-section__label">
                  Fallback Message (Sent to Customer)
                </div>
                <div
                  class="confidence-fallback-section__text confidence-fallback-section__text--sent"
                  v-html="markdownToHtml(message.content, { allowImages: false })"
                />
              </div>
            </div>
          </div>
          <!-- Regular message display -->
          <div
            v-else
            ref="systemMessageRef"
            class="chat-message__text"
            v-html="renderMarkdown(displayedContent)"
          />
        </div>
      </div>
      <!-- Translation into the reader's language: a muted line with a real toggle button -->
      <div
        v-if="showsTranslation"
        class="chat-message__translation"
        data-testid="message-translation"
      >
        <span>{{ translationLabel }}</span>
        <span aria-hidden="true">·</span>
        <button
          type="button"
          class="chat-message__translation-toggle"
          @click="showOriginal = !showOriginal"
        >
          {{ translationToggleLabel }}
        </button>
      </div>
      <div
        v-else-if="showsTranslating"
        class="chat-message__translation"
        role="status"
        data-testid="message-translating"
      >
        <Loader2 class="h-3 w-3 animate-spin" aria-hidden="true" />
        <span>{{ t("conversations.translation.translating") }}</span>
      </div>
      <!-- Timestamp below the bubble. Hidden for grouped same-minute messages.
           For sent BotAgent messages the timestamp moves inline next to the
           feedback/debug controls instead (see metadata row below). -->
      <div v-if="showsHeader && showTimestamp && !showsInlineMeta" class="chat-message__footer">
        <TooltipProvider :delay-duration="200">
          <TooltipRoot>
            <TooltipTrigger as-child>
              <span class="chat-message__time">{{ formattedTime }}</span>
            </TooltipTrigger>
            <TooltipPortal>
              <TooltipContent
                :side-offset="4"
                class="z-50 rounded-md border bg-background px-2 py-1 text-xs font-medium text-foreground shadow-md"
              >
                {{ fullDateTime }}
              </TooltipContent>
            </TooltipPortal>
          </TooltipRoot>
        </TooltipProvider>
      </div>
      <div
        v-if="isCollapsibleVariant && isSystemExpandable"
        class="chat-message__expand-button"
        @click="toggleSystemExpanded"
      >
        <ChevronDown v-if="isSystemCollapsed" class="h-3 w-3" />
        <ChevronUp v-else class="h-3 w-3" />
        {{ isSystemCollapsed ? "Expand" : "Collapse" }}
      </div>

      <!-- Pending/Failed Message States -->
      <div v-if="message.deliveryState === 'pending'" class="chat-message__status">
        <div class="flex items-center gap-1 text-xs text-neutral-muted">
          <Clock class="h-3 w-3 animate-pulse" />
          <span>Sending...</span>
        </div>
      </div>
      <div v-else-if="message.deliveryState === 'failed'" class="chat-message__status">
        <div class="flex items-center gap-2 text-xs text-red-600">
          <AlertCircle class="h-3 w-3" />
          <span>{{ message.errorMessage || "Failed to send" }}</span>
          <Button
            size="sm"
            variant="ghost"
            class="h-6 px-2 text-xs hover:bg-red-50"
            @click="handleRetryClick"
          >
            <RotateCcw class="h-3 w-3 mr-1" />
            Retry
          </Button>
        </div>
      </div>
      <!-- Provider-side failure (e.g. WhatsApp rejected the message) -->
      <div v-else-if="message.providerStatus === 'failed'" class="chat-message__status">
        <div class="flex items-center gap-2 text-xs text-red-600">
          <AlertCircle class="h-3 w-3" />
          <span>{{ providerErrorText }}</span>
        </div>
      </div>

      <div v-if="message.attachments?.length" class="chat-message__attachments">
        <div
          v-for="attachment in message.attachments"
          :key="attachment.id"
          class="chat-message__attachment"
        >
          <span v-if="failedAttachments[attachment.id]" class="chat-message__attachment-error">
            <AlertCircle class="chat-message__attachment-icon" />
            {{ t("conversations.attachment.loadFailed") }}
          </span>
          <div
            v-else-if="attachment.type.startsWith('image/')"
            class="chat-message__attachment-image"
          >
            <img
              :src="attachmentUrls[attachment.id]"
              :alt="attachment.name"
              class="chat-message__attachment-media"
              :class="{ 'chat-message__attachment-media--blurred': isBlurred(attachment) }"
            />
            <button
              v-if="isBlurred(attachment)"
              type="button"
              class="chat-message__attachment-reveal"
              @click="revealAttachment(attachment)"
            >
              <EyeOff class="chat-message__attachment-icon" />
              {{ t("conversations.attachment.reveal") }}
            </button>
          </div>
          <audio
            v-else-if="attachment.type.startsWith('audio/')"
            :src="attachmentUrls[attachment.id]"
            controls
            class="chat-message__attachment-media"
          />
          <video
            v-else-if="attachment.type.startsWith('video/')"
            :src="attachmentUrls[attachment.id]"
            controls
            class="chat-message__attachment-media"
          />
          <!-- Documents held by the virus scan (D8-4) can't be opened. -->
          <span
            v-else-if="attachment.scan && attachment.scan !== 'clean'"
            class="chat-message__attachment-file"
            :class="{ 'chat-message__attachment-error': attachment.scan !== 'pending' }"
          >
            <Hourglass v-if="attachment.scan === 'pending'" class="chat-message__attachment-icon" />
            <ShieldAlert v-else class="chat-message__attachment-icon" />
            <span>{{ attachment.name }}</span>
            <span class="opacity-70">
              ·
              {{
                attachment.scan === "pending"
                  ? t("conversations.attachment.scanning")
                  : t("conversations.attachment.scanBlocked")
              }}
            </span>
          </span>
          <a
            v-else
            href="#"
            class="chat-message__attachment-file"
            @click.prevent="openAttachment(attachment)"
          >
            <Paperclip class="chat-message__attachment-icon" />
            <span>{{ attachment.name }}</span>
            <span class="opacity-70">({{ formatFileSize(attachment.size) }})</span>
          </a>
          <p
            v-if="analysisCaption(attachment)"
            class="chat-message__attachment-analysis"
            :title="analysisCaption(attachment)"
          >
            {{ analysisCaption(attachment) }}
          </p>
        </div>
      </div>
      <!-- Queued Message Actions (Test Mode) -->
      <div v-if="isQueued && showApproval" class="chat-message__actions">
        <div class="flex gap-2 mt-2 mb-4">
          <Button size="sm" variant="success" @click="handleApproveClick">
            <Check class="h-3 w-3 mr-1" />
            {{ t("conversations.draftApproval.approve") }}
          </Button>
          <Button size="sm" variant="destructive" @click="handleBlockClick">
            <Ban class="h-3 w-3 mr-1" />
            {{ t("conversations.draftApproval.block") }}
          </Button>
        </div>
      </div>

      <!-- Sent Message Metadata & Feedback -->
      <div v-else-if="message.type === 'BotAgent' && !isQueued" class="chat-message__metadata">
        <div class="flex items-center justify-between mt-1">
          <!-- Left side: Confidence badge + Feedback controls -->
          <div class="flex items-center gap-3">
            <div v-if="message.metadata?.confidence" class="chat-message__confidence-detailed">
              <Badge
                :variant="getConfidenceBadgeVariant(message.metadata.confidenceTier)"
                class="text-xs"
              >
                {{ getConfidenceIcon(message.metadata.confidenceTier) }}
                {{ (message.metadata.confidence * 100).toFixed(0) }}% Confidence
                <span v-if="message.metadata.recheckAttempted" class="ml-1" title="Rechecked"
                  >↻</span
                >
              </Badge>
            </div>
            <MessageFeedbackControl
              v-if="showFeedback"
              :message-id="message.id"
              @feedback-submitted="handleFeedbackSubmitted"
            />
            <Button
              v-if="showSaveAsTest"
              variant="ghost"
              size="sm"
              class="text-xs"
              data-testid="save-as-test"
              @click="emit('saveAsTest', message.id)"
            >
              {{ $t("tests.save.button") }}
            </Button>
          </div>

          <!-- Right side: timestamp + debug button -->
          <div class="ml-auto flex items-center gap-2">
            <TooltipProvider v-if="showTimestamp" :delay-duration="200">
              <TooltipRoot>
                <TooltipTrigger as-child>
                  <span class="chat-message__time">{{ formattedTime }}</span>
                </TooltipTrigger>
                <TooltipPortal>
                  <TooltipContent
                    :side-offset="4"
                    class="z-50 rounded-md border bg-background px-2 py-1 text-xs font-medium text-foreground shadow-md"
                  >
                    {{ fullDateTime }}
                  </TooltipContent>
                </TooltipPortal>
              </TooltipRoot>
            </TooltipProvider>
            <TooltipProvider v-if="hasDebugData" :delay-duration="200">
              <TooltipRoot>
                <TooltipTrigger as-child>
                  <Button variant="ghost" size="sm" @click="showDebugDialog = true">
                    <Sparkles class="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipPortal>
                  <TooltipContent
                    :side-offset="4"
                    class="z-50 rounded-md border bg-background px-2 py-1 text-xs font-medium text-foreground shadow-md"
                  >
                    See Reasoning
                  </TooltipContent>
                </TooltipPortal>
              </TooltipRoot>
            </TooltipProvider>
          </div>
        </div>
      </div>
    </div>

    <!-- Approval Dialog -->
    <MessageApprovalDialog
      v-model:open="showApprovalDialog"
      :message-id="message.id"
      :original-content="message.content"
      :translation="pendingReplyTranslation"
      @approved="handleMessageApproved"
      @blocked="handleMessageBlocked"
    />

    <!-- Debug Dialog -->
    <Dialog v-model:open="showDebugDialog">
      <DialogContent class="max-w-3xl max-h-[80vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Reasoning overview</DialogTitle>
          <DialogDescription>Internal diagnostic information for this message</DialogDescription>
        </DialogHeader>

        <div class="space-y-4">
          <!-- Section 1: Execution Rationale -->
          <div v-if="message.metadata?.executionRationale" class="debug-section">
            <h3 class="debug-section__title">Execution Reasoning</h3>
            <div class="debug-section__content">
              <p class="text-sm">{{ message.metadata.executionRationale }}</p>
            </div>
          </div>

          <!-- Section 2: Company Interest Guardrail -->
          <div v-if="message.metadata?.companyInterest" class="debug-section">
            <h3 class="debug-section__title">Company Interest Assessment</h3>
            <div class="debug-section__content">
              <div class="grid grid-cols-2 gap-2 text-sm">
                <div>
                  <span class="font-medium">Status:</span>
                  <Badge
                    :variant="message.metadata.companyInterest.passed ? 'success' : 'destructive'"
                    class="ml-2"
                  >
                    {{ message.metadata.companyInterest.passed ? "Passed" : "Blocked" }}
                  </Badge>
                </div>
                <div v-if="message.metadata.companyInterest.violationType">
                  <span class="font-medium">Violation:</span>
                  <span class="ml-2">{{ message.metadata.companyInterest.violationType }}</span>
                </div>
              </div>
              <div v-if="message.metadata.companyInterest.reasoning" class="mt-3">
                <span class="font-medium text-sm">Reasoning:</span>
                <p class="text-sm mt-1 text-muted-foreground">
                  {{ message.metadata.companyInterest.reasoning }}
                </p>
              </div>
            </div>
          </div>

          <!-- Section 3: Confidence Score (Fact Grounding) -->
          <div v-if="message.metadata?.confidence" class="debug-section">
            <h3 class="debug-section__title">Confidence Assessment (Fact Grounding)</h3>
            <div class="debug-section__content">
              <!-- Overall Score -->
              <div class="grid grid-cols-2 gap-2 text-sm mb-3">
                <div>
                  <span class="font-medium">Overall Score:</span>
                  <span class="ml-2 font-mono">
                    {{ (message.metadata.confidence * 100).toFixed(1) }}%
                  </span>
                </div>
                <div>
                  <span class="font-medium">Tier:</span>
                  <Badge
                    :variant="getConfidenceBadgeVariant(message.metadata.confidenceTier)"
                    class="ml-2"
                  >
                    {{ message.metadata.confidenceTier?.toUpperCase() }}
                  </Badge>
                </div>
              </div>

              <!-- Breakdown -->
              <div v-if="message.metadata.confidenceBreakdown" class="mb-3">
                <span class="font-medium text-sm">Breakdown:</span>
                <div class="grid grid-cols-3 gap-2 mt-2">
                  <div class="text-sm">
                    <span class="text-muted-foreground">Grounding:</span>
                    <span class="ml-1 font-mono">
                      {{ (message.metadata.confidenceBreakdown.grounding * 100).toFixed(0) }}%
                    </span>
                  </div>
                  <div class="text-sm">
                    <span class="text-muted-foreground">Retrieval:</span>
                    <span class="ml-1 font-mono">
                      {{ (message.metadata.confidenceBreakdown.retrieval * 100).toFixed(0) }}%
                    </span>
                  </div>
                  <div class="text-sm">
                    <span class="text-muted-foreground">Certainty:</span>
                    <span class="ml-1 font-mono">
                      {{ (message.metadata.confidenceBreakdown.certainty * 100).toFixed(0) }}%
                    </span>
                  </div>
                </div>
              </div>

              <!-- LLM Explanation -->
              <div v-if="message.metadata.confidenceDetails">
                <span class="font-medium text-sm">AI Explanation:</span>
                <p class="text-sm mt-1 text-muted-foreground">
                  {{ message.metadata.confidenceDetails }}
                </p>
              </div>

              <!-- Recheck Info -->
              <div v-if="message.metadata.recheckAttempted" class="mt-3 text-sm text-blue-600">
                <span class="font-medium">Note:</span>
                Response was rechecked ({{ message.metadata.recheckCount || 1 }} time{{
                  message.metadata.recheckCount === 1 ? "" : "s"
                }})
              </div>
            </div>
          </div>

          <!-- Section 4: Documents Used -->
          <div v-if="message.metadata?.documentsUsed?.length" class="debug-section">
            <h3 class="debug-section__title">
              Documents Used ({{ message.metadata.documentsUsed.length }})
            </h3>
            <div class="debug-section__content">
              <div class="space-y-2">
                <div
                  v-for="doc in message.metadata.documentsUsed"
                  :key="doc.id"
                  class="flex items-center justify-between p-2 bg-muted rounded text-sm"
                >
                  <NuxtLink
                    :to="`/documents/${doc.id}`"
                    class="text-primary hover:underline font-medium"
                  >
                    {{ doc.title }}
                  </NuxtLink>
                  <span class="text-muted-foreground font-mono text-xs">
                    {{ (doc.similarity * 100).toFixed(1) }}% match
                  </span>
                </div>
              </div>
            </div>
          </div>

          <!-- Section 5: Where AI processed this reply (D14-5) -->
          <div v-if="message.metadata?.aiRegion" class="debug-section">
            <h3 class="debug-section__title">{{ t("conversations.debug.aiProcessing") }}</h3>
            <div class="debug-section__content">
              <p class="text-sm">
                {{
                  message.metadata.aiRegion === "eu"
                    ? t("conversations.debug.aiRegionEu")
                    : t("conversations.debug.aiRegionDefault")
                }}
              </p>
            </div>
          </div>

          <!-- Section 6: Performance Metadata -->
          <div
            v-if="message.metadata?.latency_ms || message.metadata?.total_tokens"
            class="debug-section"
          >
            <h3 class="debug-section__title">Performance</h3>
            <div class="debug-section__content">
              <div class="grid grid-cols-2 gap-2 text-sm">
                <div v-if="message.metadata.model">
                  <span class="font-medium">Model:</span>
                  <span class="ml-2 font-mono text-xs">{{ message.metadata.model }}</span>
                </div>
                <div v-if="message.metadata.latency_ms">
                  <span class="font-medium">Latency:</span>
                  <span class="ml-2 font-mono">{{ message.metadata.latency_ms }}ms</span>
                </div>
                <div v-if="message.metadata.total_tokens">
                  <span class="font-medium">Total Tokens:</span>
                  <span class="ml-2 font-mono">{{ message.metadata.total_tokens }}</span>
                </div>
                <div v-if="message.metadata.prompt_tokens">
                  <span class="font-medium">Prompt/Completion:</span>
                  <span class="ml-2 font-mono text-xs">
                    {{ message.metadata.prompt_tokens }}/{{ message.metadata.completion_tokens }}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" @click="showDebugDialog = false">Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted, nextTick, watch } from "vue";
import {
  User,
  Paperclip,
  Check,
  ChevronDown,
  ChevronUp,
  FileSearch,
  ListVideo,
  Frown,
  Smile,
  Laugh,
  Zap,
  BrainCircuit,
  Clock,
  Ban,
  AlertCircle,
  RotateCcw,
  Sparkles,
  EyeOff,
  Hourglass,
  ShieldAlert,
  Loader2,
} from "lucide-vue-next";
import {
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
  TooltipPortal,
  TooltipContent,
} from "reka-ui";
import { markdownToHtml } from "@/utils/markdownToHtml";
import { splitMarkdownImages } from "@/utils/splitMarkdownImages";
import { formatRelativeTimeLong } from "@/utils/date";
import { useNow } from "@/composables/useNow";
import { resolveMediaUrl } from "@/composables/useMediaUrl";
import { MessageStatus, type Message, MessageSentiment } from "@/types/message";
import { useI18n } from "vue-i18n";
import { agentNotice } from "@/utils/agentNotice";
import { languageName } from "@/utils/languages";
import type { DisplayTranslation } from "@/composables/useMessageTranslations";

const { t, locale } = useI18n();

/** Provider error codes that mean "outside the 24h customer service window". */
const WINDOW_EXPIRED_CODES = new Set(["24h_window_expired", "131047", 131047]);
/** Generic delivery codes (core retries and channel plugins) with a friendly text. */
const DELIVERY_CODE_TEXT: Record<string, string> = {
  rate_limited: "conversations.delivery.codes.retriedOut",
  graph_unavailable: "conversations.delivery.codes.retriedOut",
  worker_unavailable: "conversations.delivery.codes.retriedOut",
  worker_unreachable: "conversations.delivery.codes.retriedOut",
  delivery_uncertain: "conversations.delivery.codes.uncertain",
  send_uncertain: "conversations.delivery.codes.uncertain",
};

interface Props {
  message: Message;
  inverted?: boolean;
  showFeedback?: boolean;
  showApproval?: boolean;
  /** Offer "Save as test case" on sent AI replies (D7-12). */
  showSaveAsTest?: boolean;
  /**
   * Whether to render this message's timestamp. The parent hides it for all but
   * the last of a run of consecutive same-author messages within the same minute.
   */
  showTimestamp?: boolean;
  /** Avatar URL of the conversation's AI agent (used for BotAgent messages). */
  botAvatarUrl?: string | null;
  /** Avatar URL of the assigned human agent (used for HumanAgent messages). */
  humanAvatarUrl?: string | null;
  /** This message in the reader's translation language (useMessageTranslations). */
  translation?: DisplayTranslation | null;
  /** A translation for this message is being fetched. */
  translating?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  showFeedback: false,
  showApproval: false,
  showSaveAsTest: false,
  showTimestamp: true,
  botAvatarUrl: null,
  humanAvatarUrl: null,
  translation: null,
  translating: false,
});

// Takeover/release System messages read as "Marina Souza joined the chat"
const agentNoticeText = computed(() => {
  const notice = agentNotice(props.message);
  if (!notice) return null;
  const name = notice.name || t("conversations.agentNotice.teamMember");
  return t(`conversations.agentNotice.${notice.key}`, { name });
});

const emit = defineEmits<{
  approve: [];
  edit: [];
  reject: [];
  feedbackSubmitted: [];
  messageApproved: [messageId: string];
  messageBlocked: [messageId: string];
  retry: [messageId: string];
  saveAsTest: [messageId: string];
}>();

// Split plain agent/customer text into one bubble per image. Only regular text
// messages qualify — never the special types (Playbook/Document/Tool/System/
// ProductRecommendation), the low-confidence fallback viewer, or messages
// pending approval, so those keep their single-bubble layout.
// Customers can't embed images in their text: an <img> would load from any
// host the moment staff open the conversation. Their files come as attachments.
// AI replies keep only the images the server cleared when it sent them.
const renderMarkdown = (markdown: string): string =>
  markdownToHtml(markdown, {
    allowImages: props.message.type !== "Customer",
    allowedImageUrls:
      props.message.type === "BotAgent"
        ? (props.message.metadata?.approvedImages ?? [])
        : undefined,
  });

// Translation into the reader's language (multilingual inbox). `content` is always
// what the customer saw; the translation is shown by default when it differs.
const TRANSLATED_TYPES = ["Customer", "BotAgent", "HumanAgent"];
const showOriginal = ref(false);
const hasTranslation = computed(() => {
  const text = props.translation?.text.trim();
  return (
    TRANSLATED_TYPES.includes(props.message.type) &&
    !props.message.metadata?.originalMessage &&
    !!text &&
    text !== props.message.content.trim()
  );
});
const displayedContent = computed(() =>
  hasTranslation.value && !showOriginal.value
    ? props.translation!.text
    : props.message.content || "",
);
const showsTranslation = computed(() => hasTranslation.value && !hidesMediaPlaceholder.value);
const showsTranslating = computed(
  () =>
    props.translating &&
    !hasTranslation.value &&
    TRANSLATED_TYPES.includes(props.message.type) &&
    !hidesMediaPlaceholder.value,
);
const nameOf = (code: string) => languageName(code, locale?.value);
// A team member's reply: `content` is what was sent, the translation is what they wrote.
const isTeamReply = computed(() => props.message.type === "HumanAgent");
const translationLabel = computed(() => {
  const source = props.translation?.sourceLanguage;
  if (isTeamReply.value) {
    return source
      ? t("conversations.translation.sentIn", { language: nameOf(source) })
      : t("conversations.translation.sentTranslated");
  }
  return source
    ? t("conversations.translation.translatedFrom", { language: nameOf(source) })
    : t("conversations.translation.translated");
});
const translationToggleLabel = computed(() => {
  if (showOriginal.value) return t("conversations.translation.showTranslation");
  return isTeamReply.value
    ? t("conversations.translation.showSent")
    : t("conversations.translation.showOriginal");
});
// The approval dialog shows the reviewer's translation of a pending AI reply.
const pendingReplyTranslation = computed(() => (hasTranslation.value ? props.translation : null));

const SPLIT_EXCLUDED_TYPES = ["Playbook", "Document", "Tool", "ProductRecommendation", "System"];
const contentSegments = computed(() => splitMarkdownImages(displayedContent.value));
const isImageSegment = (segment: string): boolean =>
  /^!\[[^\]]*\]\([^)]*\)\s*$/.test(segment.trim());
// "[Customer sent a photo]" is the line the AI reads; staff see the files themselves.
// A file-only message (staff composer, AI send_attachment) has no text bubble either.
const hidesMediaPlaceholder = computed(
  () =>
    (props.message.metadata?.mediaPlaceholder === true || !props.message.content?.trim()) &&
    !!props.message.attachments?.length,
);

const isSegmented = computed(
  () =>
    !SPLIT_EXCLUDED_TYPES.includes(props.message.type) &&
    !props.message.metadata?.originalMessage &&
    props.message.status !== MessageStatus.PENDING &&
    contentSegments.value.length > 1,
);

// Approval dialog state
const showApprovalDialog = ref(false);

// Debug dialog state
const showDebugDialog = ref(false);

const hasDebugData = computed(() => {
  return !!(
    props.message.metadata?.executionRationale ||
    props.message.metadata?.confidence ||
    props.message.metadata?.documentsUsed?.length ||
    props.message.metadata?.companyInterest ||
    props.message.metadata?.aiRegion
  );
});

// Check if message is queued (delivery_state = 'queued')
const isQueued = computed(() => {
  return props.message.deliveryState === "queued" || props.message.delivery_state === "queued";
});

// Sent BotAgent messages render an inline metadata row (feedback + debug). The
// timestamp lives in that row instead of the standalone footer below the bubble.
const showsInlineMeta = computed(() => props.message.type === "BotAgent" && !isQueued.value);

const providerErrorText = computed(() => {
  const error = props.message.providerError;
  if (error?.code !== undefined && WINDOW_EXPIRED_CODES.has(error.code)) {
    return t("conversations.delivery.windowExpired");
  }
  const friendly = typeof error?.code === "string" ? DELIVERY_CODE_TEXT[error.code] : undefined;
  if (friendly) {
    return t(friendly);
  }
  const text = error?.title ?? error?.message ?? error?.code;
  return text !== undefined && text !== "" ? String(text) : t("conversations.delivery.failed");
});

type MessageAttachment = NonNullable<Message["attachments"]>[number];

// Attachments are private uploads: images, audio and video are fetched with the
// session as soon as the message renders; other files only when clicked.
const attachmentUrls = ref<Record<string, string>>({});
const failedAttachments = ref<Record<string, boolean>>({});

const isInlineMedia = (type: string): boolean => /^(image|audio|video)\//.test(type);

watch(
  () => props.message.attachments,
  (attachments) => {
    for (const attachment of attachments ?? []) {
      if (!isInlineMedia(attachment.type) || attachmentUrls.value[attachment.id]) continue;
      resolveMediaUrl(attachment)
        .then((url) => {
          attachmentUrls.value[attachment.id] = url;
        })
        .catch(() => {
          failedAttachments.value[attachment.id] = true;
        });
    }
  },
  { immediate: true },
);

const openAttachment = async (attachment: MessageAttachment): Promise<void> => {
  try {
    const link = document.createElement("a");
    link.href = await resolveMediaUrl(attachment);
    link.download = attachment.name;
    link.rel = "noopener";
    link.click();
  } catch {
    failedAttachments.value[attachment.id] = true;
  }
};

// ID documents and payment cards (D8-12) stay blurred until a staff member
// clicks reveal. Photos not read yet are blurred too, so a card photo is never
// shown in the clear while the vision pass is still running.
const revealedAttachments = ref<Record<string, boolean>>({});

const isBlurred = (attachment: MessageAttachment): boolean => {
  if (revealedAttachments.value[attachment.id]) return false;
  const analysis = attachment.analysis;
  return (
    analysis?.status === "pending" ||
    analysis?.withheld === true ||
    analysis?.class === "id_document" ||
    analysis?.class === "card"
  );
};

const revealAttachment = (attachment: MessageAttachment): void => {
  revealedAttachments.value[attachment.id] = true;
};

// What the AI read from a customer's photo or PDF (D8-11), shown under the file.
const analysisCaption = (attachment: MessageAttachment): string => {
  const analysis = attachment.analysis;
  if (!analysis) return "";
  if (analysis.status === "pending") return t("conversations.attachment.analysisPending");
  if (analysis.withheld) {
    return analysis.class === "card"
      ? t("conversations.attachment.withheldCard")
      : t("conversations.attachment.withheldId");
  }
  if (analysis.status === "done" && analysis.description) {
    return t("conversations.attachment.analysisRead", { description: analysis.description });
  }
  if (analysis.status === "failed") return t("conversations.attachment.analysisFailed");
  return "";
};

const formatFileSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const handleApproveClick = () => {
  showApprovalDialog.value = true;
};

const handleBlockClick = () => {
  showApprovalDialog.value = true;
};

const handleMessageApproved = (messageId: string) => {
  emit("messageApproved", messageId);
};

const handleMessageBlocked = (messageId: string) => {
  emit("messageBlocked", messageId);
};

const handleFeedbackSubmitted = () => {
  emit("feedbackSubmitted");
};

const handleRetryClick = () => {
  emit("retry", props.message.id);
};

// System message collapse/expand logic
const systemMessageRef = ref<HTMLElement | null>(null);
const isSystemExpandable = ref(false);
const isSystemCollapsed = ref(false);
const isCollapsibleVariant = computed(() =>
  ["System", "Tool", "Document", "Playbook"].includes(props.message.type),
);

// Original message toggle for low-confidence fallback
const showOriginalMessage = ref(false);
const toggleOriginalMessage = () => {
  showOriginalMessage.value = !showOriginalMessage.value;
};

const checkSystemMessageHeight = async () => {
  if (isCollapsibleVariant.value && systemMessageRef.value) {
    await nextTick();
    const element = systemMessageRef.value;

    // Use offsetHeight which gives the actual rendered height
    const height = element.offsetHeight;
    // Convert 10rem to pixels (assuming 1rem = 16px)
    const tenRemInPixels = 10 * 16;

    isSystemExpandable.value = height > tenRemInPixels;
    if (isSystemExpandable.value) {
      isSystemCollapsed.value = true;
    }
  }
};

const toggleSystemExpanded = () => {
  isSystemCollapsed.value = !isSystemCollapsed.value;
};

onMounted(() => {
  checkSystemMessageHeight();
});

// Also check when content changes
watch(
  () => props.message.content,
  () => {
    if (isCollapsibleVariant.value) {
      nextTick(() => checkSystemMessageHeight());
    }
  },
);

const { formatDateTime } = useOrgDateTime();
const now = useNow();

// Long-form relative time ("3 minutes ago"), falling back to an absolute
// date+time once the message is older than the relative window. Re-evaluates
// as the shared `now` clock ticks so it stays accurate.
const formattedTime = computed(() => {
  const relative = formatRelativeTimeLong(props.message.created_at, now.value);
  return relative ?? formatDateTime(props.message.created_at);
});

// Absolute date + time, shown as a tooltip when hovering the timestamp.
const fullDateTime = computed(() => formatDateTime(props.message.created_at));

// Image avatar: the AI agent's avatar for bot messages, the assigned human's
// avatar for human-agent messages. Null → fall back to an icon (or nothing).
const avatarImageUrl = computed<string | null>(() => {
  if (props.message.type === "HumanAgent") return props.humanAvatarUrl ?? null;
  if (props.message.type === "BotAgent") return props.botAvatarUrl ?? null;
  return null;
});

// Icon fallback when there is no avatar image. BotAgent intentionally returns
// null: with no configured agent avatar we show nothing rather than a robot.
const avatarIcon = computed(() => {
  if (props.message.type === "Customer") {
    const sentimentIcon = {
      positive: Laugh,
      negative: Frown,
      neutral: Smile,
    };
    return sentimentIcon[props.message.sentiment as MessageSentiment] || User;
  }

  if (props.message.type === "BotAgent") return null;
  if (props.message.type === "HumanAgent") return User;
  return User;
});

// True when the avatar slot has nothing to render (used to drop its background).
const isAvatarEmpty = computed(() => !avatarImageUrl.value && !avatarIcon.value);

// Only the three "authored" message types render a sender header + timestamp.
const showsHeader = computed(() =>
  ["BotAgent", "HumanAgent", "Customer"].includes(props.message.type),
);

// Confidence display helpers
const getConfidenceBadgeVariant = (tier: string | undefined) => {
  if (!tier) return "secondary";
  switch (tier) {
    case "high":
      return "success";
    case "medium":
      return "warning";
    case "low":
      return "destructive";
    default:
      return "secondary";
  }
};

const getConfidenceIcon = (tier: string | undefined) => {
  if (!tier) return "";
  switch (tier) {
    case "high":
      return "✓";
    case "medium":
      return "⚡";
    case "low":
      return "⚠";
    default:
      return "";
  }
};
</script>

<style lang="scss">
/* Base message container */

.chat-message {
  display: flex;
  font-size: 0.875rem;
  justify-content: flex-start;
  flex-direction: row-reverse;
  gap: 0.5rem;
  --bubble-bg: var(--color-blue-700);
  --bubble-fg: var(--color-white);
}

.chat-message__system-content {
  font-size: 0.75rem;
  margin-top: 0.5rem;
}

.chat-message--Customer {
  flex-direction: row;
}

.chat-message--inverted {
  flex-direction: row;
}
.chat-message--inverted.chat-message--Customer {
  flex-direction: row-reverse;
}

.chat-message__header {
  display: flex;
  align-items: baseline;
  justify-content: flex-end;
  flex-direction: inherit;
}

.chat-message--Customer .chat-message__header {
  justify-content: flex-start;
}

/* Timestamp row below the bubble, aligned to the message's side. */
.chat-message__footer {
  display: flex;
  justify-content: flex-end;
  margin-top: 0.25rem;
}

.chat-message--Customer .chat-message__footer {
  justify-content: flex-start;
}

.chat-message--inverted .chat-message__footer {
  justify-content: flex-start;
}

.chat-message--inverted.chat-message--Customer .chat-message__footer {
  justify-content: flex-end;
}

.chat-message--no-header,
.chat-message--System {
  margin-inline: 2.5rem;
}

/* min-width: 0 lets the flex item shrink below a long URL or id on phones. */
.chat-message__content {
  position: relative;
  min-width: 0;
  max-width: min(60ch, 85%);
  overflow-wrap: anywhere;
}

/* Code blocks and tables in a reply scroll inside the bubble instead of widening it. */
.chat-message__text pre,
.chat-message__text table {
  display: block;
  max-width: 100%;
  overflow-x: auto;
}

.chat-message__bubble {
  border-radius: var(--border-radius-md);
  overflow: hidden;
  background-color: var(--bubble-bg);
  color: var(--bubble-fg);
  padding: 0.5rem 1rem;
}

/* Stacked segment bubbles (one per image) read as separate messages. */
.chat-message__bubble + .chat-message__bubble {
  margin-top: 0.375rem;
}

/* Image-only bubbles: no padding, a 4px blue border, blue background.
   Capped at 2/3 of the normal message max-width (60ch). */
.chat-message__bubble--image {
  padding: 0;
  border: 4px solid var(--color-blue-700);
  background-color: var(--color-blue-700);
  max-width: 40ch;
  /* Follow the message's side (mirrors the flex-direction rules above).
     Default (agent) messages are right-aligned, so push the narrower image
     bubble to the right. */
  margin-left: auto;
  margin-right: 0;
}

/* Left-aligned messages (Customer, or inverted) → image bubble to the left. */
.chat-message--Customer .chat-message__bubble--image,
.chat-message--inverted .chat-message__bubble--image {
  margin-left: 0;
  margin-right: auto;
}

/* Inverted Customer flips back to right-aligned. */
.chat-message--inverted.chat-message--Customer .chat-message__bubble--image {
  margin-left: auto;
  margin-right: 0;
}

.chat-message__bubble--image img {
  border-radius: 0;
}

.chat-message__bubble--collapsed {
  max-height: 10rem;
  overflow: hidden;
  position: relative;
  &::after {
    content: "";
    height: 4rem;
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    background: linear-gradient(to bottom, transparent, var(--bubble-bg));
  }
}

.chat-message__bubble--expanded {
  max-height: none;
  overflow: visible;
}

.chat-message__bubble--expanded::after {
  display: none;
}

.chat-message__bubble--needs-approval {
  position: relative;
  animation: approval-pulse 2s ease-in-out infinite;
  border: 1px dashed var(--color-neutral-400);
  --bubble-bg: var(--color-neutral-100);
  --bubble-fg: var(--color-neutral-800);
}

@keyframes approval-pulse {
  0% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--color-neutral-600) 50%, transparent);
  }
  100% {
    box-shadow: 0 0 0 0.5rem color-mix(in srgb, var(--color-neutral-600) 0%, transparent);
  }
}

/* Pending state - semi-transparent */
.chat-message--pending {
  opacity: 0.6;
}

.chat-message__bubble--pending {
  position: relative;
}

/* Failed state - error styling */
.chat-message--failed {
  opacity: 1;
}

.chat-message__bubble--failed {
  border: 1px solid var(--color-red-500);
  background-color: color-mix(in srgb, var(--color-red-50) 50%, var(--bubble-bg));
}

.chat-message__status {
  margin-top: 0.25rem;
  padding: 0.25rem 0;
}

.chat-message__attachments {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin-top: 0.5rem;
  max-width: 20rem;
}

.chat-message__attachment-media {
  display: block;
  max-width: 100%;
  border-radius: 0.5rem;
}

.chat-message__attachment-file {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 0.75rem;
  text-decoration: underline;
}

.chat-message__attachment-error {
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  font-size: 0.75rem;
  color: var(--color-red-600);
}

.chat-message__attachment-image {
  position: relative;
  overflow: hidden;
  border-radius: inherit;
}

.chat-message__attachment-media--blurred {
  filter: blur(24px);
}

.chat-message__attachment-reveal {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.375rem;
  font-size: 0.75rem;
  font-weight: 500;
  color: #fff;
  background: rgb(0 0 0 / 0.35);
}

.chat-message__attachment-reveal:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -4px;
}

.chat-message__attachment-analysis {
  margin-top: 0.25rem;
  font-size: 0.75rem;
  line-height: 1.1rem;
  opacity: 0.75;
}

.chat-message__attachment-icon {
  width: 0.75rem;
  height: 0.75rem;
  flex-shrink: 0;
}

.chat-message__expand-button {
  padding: 0.5rem;
  font-size: 0.75rem;
  cursor: pointer;
  text-align: center;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
}

/* Theme Variations */
.chat-message--Customer {
  --bubble-bg: var(--color-neutral-100);
  --bubble-fg: var(--color-neutral);
}

.chat-message--HumanAgent {
  --bubble-bg: var(--color-green-600);
  --bubble-fg: var(--color-white);
}

.chat-message--System {
  --bubble-bg: #ecf3fe;
  --bubble-fg: var(--foreground);
}

.chat-message--Document {
  --bubble-bg: var(--color-document-100);
  --bubble-fg: var(--color-document-600);
}

.chat-message--Playbook {
  --bubble-bg: var(--color-green-100);
  --bubble-fg: var(--color-green-700);
}

.chat-message--Tool {
  --bubble-bg: var(--color-purple-50);
  --bubble-fg: var(--color-purple-700);
}

.chat-message--Tool.chat-message--has-error {
  --bubble-bg: var(--color-red-50);
  --bubble-fg: var(--color-red-700);
}

/* Product recommendation cards bring their own layout/colors — the bubble must
   not paint a background or tint the inherited text (cards use color: inherit). */
.chat-message--ProductRecommendation {
  --bubble-bg: transparent;
  --bubble-fg: var(--foreground);
}

.chat-message--ProductRecommendation .chat-message__bubble {
  padding: 0;
}

/* Avatar */
.chat-message__avatar {
  min-width: 2rem;
  min-height: 2rem;
  max-width: 2rem;
  max-height: 2rem;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 1rem;
  overflow: hidden;

  svg {
    height: 1em;
    width: 1em;
  }
}

.chat-message__avatar-image {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.chat-message--Customer .chat-message__avatar {
  background-color: var(--bubble-bg);
  color: var(--bubble-fg);
}

.chat-message--BotAgent .chat-message__avatar {
  @apply bg-blue-100 text-blue-600;
}

/* No avatar to show (e.g. agent without a configured avatar): keep the slot for
   alignment but render nothing — no background, no icon. Specificity matches the
   per-type avatar rules above so it reliably wins. */
.chat-message__avatar.chat-message__avatar--empty {
  background-color: transparent;
}

.chat-message__translation {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem;
  margin-top: 0.25rem;
  font-size: 0.75rem;
  color: var(--color-neutral-muted);
}

.chat-message:not(.chat-message--Customer):not(.chat-message--inverted) .chat-message__translation,
.chat-message--inverted.chat-message--Customer .chat-message__translation {
  justify-content: flex-end;
}

.chat-message__translation-toggle {
  text-decoration: underline;
  text-underline-offset: 2px;
  border-radius: 0.125rem;
}

.chat-message__translation-toggle:hover {
  color: var(--color-neutral);
}

.chat-message__translation-toggle:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

.chat-message__time {
  font-size: 0.75rem;
  color: var(--color-neutral-muted);
}

.chat-message {
  a {
    text-decoration: underline;
  }
}

/* Confidence Fallback Viewer Styles */
.confidence-fallback-viewer {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  font-size: 0.875rem;
  min-width: 50ch;
}

.confidence-fallback-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
  cursor: pointer;
  transition: opacity 0.2s;

  &:hover {
    opacity: 0.8;
  }
}

.confidence-fallback-header__left {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.confidence-fallback-header__right {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.confidence-fallback-content {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding-top: 0.5rem;
}

.confidence-fallback-section {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.confidence-fallback-section__label {
  font-size: 0.75rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  opacity: 0.7;
}

.chat-message__text p {
  margin-bottom: 0.5rem;
}

.chat-message__text p:last-child {
  margin-bottom: 0;
}

/* Markdown images render as their own block, sized to the bubble. */
.chat-message__text img {
  display: block;
  max-width: 100%;
  height: auto;
  border-radius: var(--border-radius-md);
}

.confidence-fallback-section__text {
  background: rgba(255, 255, 255, 0.5);
  color: var(--color-neutral-700);
  border-radius: 0.375rem;
  padding: 0.75rem;
  border-left: 3px solid var(--color-orange-500);
}

.confidence-fallback-section__text--sent {
  border-left-color: var(--color-green-500);
}

/* Debug Dialog Styles */
.debug-section {
  border: 1px solid hsl(var(--border));
  border-radius: var(--border-radius-md);
  overflow: hidden;
  background-color: var(--color-neutral-100);
}

.debug-section__title {
  font-size: 0.875rem;
  font-weight: 600;
  padding: 1rem;
  text-transform: uppercase;
  color: var(--color-neutral-400);
  letter-spacing: 0.1em;
}

.debug-section__content {
  padding: 1rem;
  padding-top: 0;
}
</style>
