<template>
  <div class="h-full flex flex-col">
    <!-- Header -->
    <div
      class="border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60"
    >
      <div class="flex items-center justify-between gap-2 px-3 py-2 md:px-6 md:py-4">
        <!-- Playground Mode Header -->
        <template v-if="isPlaygroundMode">
          <div class="flex items-center gap-2 md:gap-4 min-w-0">
            <Button
              variant="ghost"
              class="shrink-0"
              :aria-label="$t('conversations.detail.exitPlayground')"
              @click="exitPlayground"
            >
              <X class="h-4 w-4 sm:me-2" />
              <span class="hidden sm:inline">{{ $t("conversations.detail.exitPlayground") }}</span>
            </Button>
            <div class="min-w-0">
              <div class="flex items-center gap-2 min-w-0">
                <h1 class="text-xl font-semibold truncate">
                  {{ $t("conversations.detail.playgroundTitle") }}
                </h1>
                <Badge variant="outline" class="text-xs max-sm:!hidden">
                  <Info class="h-3 w-3 me-1" />
                  {{ $t("conversations.detail.autoSends") }}
                </Badge>
                <Badge
                  v-if="conversation"
                  :variant="isLiveStore ? 'destructive' : 'outline'"
                  class="text-xs shrink-0"
                  data-testid="playground-action-mode"
                >
                  <FlaskConical v-if="!isLiveStore" class="h-3 w-3 me-1" />
                  <Zap v-else class="h-3 w-3 me-1" />
                  {{
                    isLiveStore
                      ? $t("conversations.detail.liveStoreBadge")
                      : $t("conversations.detail.simulatedBadge")
                  }}
                </Badge>
                <Badge
                  v-if="testedDraft"
                  variant="warning"
                  class="text-xs shrink-0"
                  data-testid="playground-draft"
                >
                  {{ $t("conversations.detail.testingDraft") }}
                </Badge>
              </div>
              <p class="text-sm text-neutral-muted hidden sm:block">
                {{ $t("conversations.detail.playgroundDescription") }}
                <ThumbsUp class="icon" />/<ThumbsDown class="icon" />
                {{ $t("conversations.detail.rateQuality") }}
              </p>
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <!-- Desktop actions -->
            <div class="hidden md:flex items-center gap-2">
              <Button v-if="isLocalhost" variant="outline" size="sm" @click="copyConversationJson">
                <Braces class="h-4 w-4 me-2" />
                Copy JSON
              </Button>
              <Button
                v-if="conversation?.playbook_id"
                variant="outline"
                size="sm"
                @click="showSuggestDialog = true"
              >
                <Sparkles class="h-4 w-4 me-2" />
                {{ $t("suggest.improveFromConversation") }}
              </Button>
              <Button
                v-if="conversation"
                variant="outline"
                size="sm"
                data-testid="improve-knowledge-button"
                @click="showKnowledgeDialog = true"
              >
                <BookOpen class="h-4 w-4 me-2" />
                {{ $t("knowledgeSuggest.improveFromConversation") }}
              </Button>
              <Button
                v-if="conversation"
                variant="outline"
                size="sm"
                :loading="isSwitchingActionMode"
                @click="toggleActionMode"
              >
                {{
                  isLiveStore
                    ? $t("conversations.detail.useSimulatedActions")
                    : $t("conversations.detail.useLiveStore")
                }}
              </Button>
              <Button
                variant="outline"
                size="sm"
                :disabled="isResetting"
                @click="resetConversation"
              >
                <RefreshCw class="h-4 w-4 me-2" />
                {{ $t("conversations.detail.newTest") }}
              </Button>
            </div>
            <!-- Mobile actions -->
            <DropdownMenu class="md:hidden">
              <DropdownMenuTrigger as-child>
                <Button
                  variant="outline"
                  size="icon"
                  :tooltip="$t('conversations.detail.moreActions')"
                >
                  <MoreHorizontal class="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem :disabled="isResetting" @click="resetConversation">
                  <RefreshCw class="me-2 h-4 w-4" />
                  {{ $t("conversations.detail.newTest") }}
                </DropdownMenuItem>
                <DropdownMenuItem
                  v-if="conversation"
                  :disabled="isSwitchingActionMode"
                  @click="toggleActionMode"
                >
                  <Zap class="me-2 h-4 w-4" />
                  {{
                    isLiveStore
                      ? $t("conversations.detail.useSimulatedActions")
                      : $t("conversations.detail.useLiveStore")
                  }}
                </DropdownMenuItem>
                <DropdownMenuItem v-if="isLocalhost" @click="copyConversationJson">
                  <Braces class="me-2 h-4 w-4" />
                  Copy JSON
                </DropdownMenuItem>
                <DropdownMenuItem
                  v-if="conversation?.playbook_id"
                  @click="showSuggestDialog = true"
                >
                  <Sparkles class="me-2 h-4 w-4" />
                  {{ $t("suggest.improveFromConversation") }}
                </DropdownMenuItem>
                <DropdownMenuItem v-if="conversation" @click="showKnowledgeDialog = true">
                  <BookOpen class="me-2 h-4 w-4" />
                  {{ $t("knowledgeSuggest.improveFromConversation") }}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="ghost"
              size="icon"
              class="lg:!hidden"
              data-testid="conversation-details-toggle"
              :tooltip="$t('conversations.detail.details')"
              @click="showDetailsSheet = true"
            >
              <PanelRight class="h-4 w-4" />
            </Button>
          </div>
        </template>

        <!-- Regular Conversation Header -->
        <template v-else>
          <div class="flex items-center gap-2 md:gap-4 min-w-0">
            <Button
              variant="ghost"
              class="shrink-0"
              :aria-label="$t('conversations.detail.backToConversations')"
              @click="goBack"
            >
              <ArrowLeft class="rtl:-scale-x-100 h-4 w-4 sm:me-2" />
              <span class="hidden sm:inline">{{
                $t("conversations.detail.backToConversations")
              }}</span>
            </Button>
            <div class="min-w-0">
              <h1 class="text-xl font-semibold truncate">
                {{ conversationTitle || $t("conversations.detail.loading") }}
              </h1>
              <p class="text-sm text-neutral-muted hidden sm:block">
                {{
                  $t("conversations.detail.conversationNumber", {
                    id: conversation?.id?.slice(0, 8),
                  })
                }}
              </p>
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <Badge
              v-if="customerLanguage"
              variant="outline"
              class="max-sm:!hidden"
              data-testid="customer-language"
              :title="$t('conversations.translation.customerLanguage')"
            >
              <Languages class="h-3 w-3 me-1" aria-hidden="true" />
              <span class="sr-only">{{ $t("conversations.translation.customerLanguage") }}:</span>
              {{ languageName(customerLanguage, locale) }}
            </Badge>
            <Badge :variant="getStatusVariant(conversation?.status)">
              <component :is="getStatusIcon(conversation?.status)" class="h-3 w-3 me-1" />
              {{ formatStatus(conversation?.status) }}
            </Badge>
            <Badge
              v-if="isTestMode"
              :variant="isTestMode ? 'default' : 'secondary'"
              class="bg-orange-100 text-orange-700 hover:bg-orange-200 max-sm:!hidden"
            >
              <ShieldAlert class="h-3 w-3 me-1" />
              {{
                $t("conversations.detail.testMode", {
                  state: isTestMode
                    ? $t("conversations.detail.testModeOn")
                    : $t("conversations.detail.testModeOff"),
                })
              }}
            </Badge>
            <Button
              v-if="conversation?.status === 'open' || conversation?.status === 'pending-human'"
              size="sm"
              data-testid="take-over-button"
              @click="takeOverConversation"
            >
              <UserCheck class="h-4 w-4 me-2" />
              {{ $t("conversations.detail.takeOver") }}
            </Button>
            <!-- Secondary actions -->
            <DropdownMenu>
              <DropdownMenuTrigger as-child>
                <Button
                  variant="outline"
                  size="icon"
                  data-testid="conversation-actions-menu"
                  :loading="isExporting || isMarkingSpam"
                  :tooltip="$t('conversations.detail.moreActions')"
                >
                  <MoreHorizontal class="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  v-if="conversation?.playbook_id"
                  @click="showSuggestDialog = true"
                >
                  <Sparkles class="me-2 h-4 w-4" />
                  {{ $t("suggest.improveFromConversation") }}
                </DropdownMenuItem>
                <DropdownMenuItem
                  v-if="conversation"
                  data-testid="improve-knowledge-button"
                  @click="showKnowledgeDialog = true"
                >
                  <BookOpen class="me-2 h-4 w-4" />
                  {{ $t("knowledgeSuggest.improveFromConversation") }}
                </DropdownMenuItem>
                <template v-if="userStore.canExportConversations">
                  <DropdownMenuSeparator />
                  <DropdownMenuItem :disabled="isExporting" @click="exportConversation('pdf')">
                    <FileText class="me-2 h-4 w-4" />
                    {{ $t("conversations.detail.exportPdf") }}
                  </DropdownMenuItem>
                  <DropdownMenuItem :disabled="isExporting" @click="exportConversation('csv')">
                    <FileSpreadsheet class="me-2 h-4 w-4" />
                    {{ $t("conversations.detail.exportCsv") }}
                  </DropdownMenuItem>
                  <DropdownMenuItem data-testid="open-evidence-pack" @click="openEvidencePack">
                    <FileCheck class="me-2 h-4 w-4" />
                    {{ $t("conversations.detail.evidencePack") }}
                  </DropdownMenuItem>
                </template>
                <DropdownMenuItem v-if="isLocalhost" @click="copyConversationJson">
                  <Braces class="me-2 h-4 w-4" />
                  Copy JSON
                </DropdownMenuItem>
                <template v-if="conversation && !conversation.spam_flagged_at">
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    class="text-destructive"
                    data-testid="mark-spam-button"
                    :disabled="isMarkingSpam"
                    @click="markSpam"
                  >
                    <ShieldAlert class="me-2 h-4 w-4" />
                    {{ $t("home.spam.markSpam") }}
                  </DropdownMenuItem>
                </template>
              </DropdownMenuContent>
            </DropdownMenu>
            <!-- The details panel is inline on lg+; Button's scoped display beats a plain lg:hidden -->
            <Button
              variant="ghost"
              size="icon"
              class="lg:!hidden"
              data-testid="conversation-details-toggle"
              :tooltip="$t('conversations.detail.details')"
              @click="showDetailsSheet = true"
            >
              <PanelRight class="h-4 w-4" />
            </Button>
          </div>
        </template>
      </div>
    </div>

    <!-- Main Content -->
    <div class="flex flex-1 overflow-hidden">
      <!-- Left Side: Conversation Thread -->
      <div class="flex-1 flex flex-col">
        <ProductCaseBanner
          v-if="productCase && conversation"
          :conversation-id="conversation.id"
          :product-case="productCase"
          @forwarded="onProductCaseForwarded"
        />
        <SpamBanner
          v-if="conversation?.spam_flagged_at && !isPlaygroundMode"
          :conversation-id="conversation.id"
          :spam-reason="conversation.spam_reason"
          :metadata="conversationMetadata"
          @cleared="fetchConversation"
        />
        <TranslationOfferBanner
          v-if="translationOfferStep && conversationLanguage && interfaceLanguage"
          :step="translationOfferStep"
          :conversation-language="conversationLanguage"
          :reader-language="interfaceLanguage"
          @translate="conversationOnlyLanguage = interfaceLanguage"
          @dismiss="dismissTranslationOffer"
          @enabled="conversationOnlyLanguage = null"
        />
        <!-- Messages Container -->
        <div ref="messagesContainer" class="flex-1 overflow-y-auto p-3 md:p-6 space-y-4 bg-white">
          <!-- Playground Loading State -->
          <div v-if="isPlaygroundMode && messagesLoading" class="space-y-4">
            <div v-for="i in 3" :key="i" class="animate-pulse">
              <div class="flex space-x-3 rtl:space-x-reverse">
                <div class="w-8 h-8 bg-gray-200 rounded-full" />
                <div class="flex-1">
                  <div class="h-3 bg-gray-200 rounded w-1/4 mb-2" />
                  <div class="h-10 bg-gray-200 rounded w-3/4" />
                </div>
              </div>
            </div>
          </div>

          <!-- Playground Empty State -->
          <div v-else-if="isPlaygroundMode && messages.length === 0" class="text-center py-12">
            <MessageSquare class="h-12 w-12 text-neutral-muted mx-auto mb-4" />
            <p class="text-neutral-muted">{{ $t("conversations.detail.sendMessageToStart") }}</p>
          </div>

          <!-- Playground Messages -->
          <TransitionGroup
            v-else-if="isPlaygroundMode"
            name="message"
            tag="div"
            class="space-y-4"
            enter-active-class="transition ease-out duration-200"
            enter-from-class="opacity-0 translate-y-1"
            enter-to-class="opacity-100 translate-y-0"
          >
            <ChatMessage
              v-for="(message, index) in messages"
              :key="message.id"
              :message="message as Message"
              :inverted="true"
              :show-feedback="true"
              :show-timestamp="shouldShowTimestamp(messages, index)"
              :bot-avatar-url="botAvatarUrl"
              :human-avatar-url="humanAvatarUrl"
              @retry="retryMessage"
            />
          </TransitionGroup>

          <!-- Agent Typing indicator (outside TransitionGroup) -->
          <div v-if="isPlaygroundMode">
            <div v-if="isAgentTyping" class="flex space-x-3 max-w-2xl rtl:space-x-reverse">
              <div class="w-8 h-8"></div>
              <div class="max-w-sm">
                <div class="bg-background-tertiary p-3 rounded-lg">
                  <div class="flex space-x-1 rtl:space-x-reverse">
                    <div class="w-1 h-1 bg-neutral-700 rounded-full animate-bounce" />
                    <div
                      class="w-1 h-1 bg-neutral-700 rounded-full animate-bounce"
                      style="animation-delay: 0.1s"
                    />
                    <div
                      class="w-1 h-1 bg-neutral-700 rounded-full animate-bounce"
                      style="animation-delay: 0.2s"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Regular Conversation Loading State -->
          <div v-else-if="loading" class="space-y-4">
            <div v-for="i in 5" :key="i" class="animate-pulse">
              <div class="flex space-x-3 rtl:space-x-reverse">
                <div class="w-8 h-8 bg-gray-200 rounded-full" />
                <div class="flex-1">
                  <div class="h-3 bg-gray-200 rounded w-1/4 mb-2" />
                  <div class="h-10 bg-gray-200 rounded w-3/4" />
                </div>
              </div>
            </div>
          </div>

          <!-- Regular Conversation Empty State -->
          <div v-else-if="conversation?.messages?.length === 0" class="text-center py-12">
            <MessageSquare class="h-12 w-12 text-neutral-muted mx-auto mb-4" />
            <p class="text-neutral-muted">{{ $t("conversations.detail.noMessages") }}</p>
          </div>

          <!-- Regular Conversation Messages -->
          <div v-else class="space-y-4">
            <!-- Conversation Start -->
            <div class="text-center">
              <div
                class="inline-flex items-center px-3 py-1 bg-background-tertiary rounded-full text-sm text-neutral-muted"
              >
                <Clock class="h-3 w-3 me-1" />
                {{
                  $t("conversations.detail.conversationStarted", {
                    date: formatDateTime(conversation?.created_at),
                  })
                }}
              </div>
            </div>

            <!-- Messages -->
            <TransitionGroup
              name="message"
              enter-active-class="transition ease-out duration-200"
              enter-from-class="opacity-0 translate-y-1"
              enter-to-class="opacity-100 translate-y-0"
            >
              <ChatMessage
                v-for="(message, index) in conversation?.messages"
                :id="`message-${message.id}`"
                :key="message.id"
                :class="{
                  'rounded-lg ring-2 ring-primary ring-offset-2':
                    message.id === highlightedMessageId,
                }"
                :message="message as Message"
                :show-feedback="true"
                :show-approval="true"
                :show-save-as-test="true"
                :show-timestamp="shouldShowTimestamp(conversation?.messages, index)"
                :bot-avatar-url="botAvatarUrl"
                :human-avatar-url="humanAvatarUrl"
                :translation="translationFor(message)"
                :translating="isTranslating(message.id)"
                @message-approved="handleMessageApproved"
                @message-blocked="handleMessageBlocked"
                @feedback-submitted="handleFeedbackSubmitted"
                @retry="retryMessage"
                @save-as-test="openSaveAsTest"
              />
            </TransitionGroup>

            <!-- Typing indicator -->
            <div v-if="isTyping" class="flex space-x-3 max-w-2xl rtl:space-x-reverse">
              <div class="w-8 h-8 bg-primary/10 rounded-full flex items-center justify-center">
                <Bot class="h-4 w-4 text-primary" />
              </div>
              <div class="flex-1">
                <div class="bg-background-tertiary p-3 rounded-lg">
                  <div class="flex space-x-1 rtl:space-x-reverse">
                    <div class="w-2 h-2 bg-neutral-muted/50 rounded-full animate-bounce" />
                    <div
                      class="w-2 h-2 bg-neutral-muted/50 rounded-full animate-bounce"
                      style="animation-delay: 0.1s"
                    />
                    <div
                      class="w-2 h-2 bg-neutral-muted/50 rounded-full animate-bounce"
                      style="animation-delay: 0.2s"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Human Takeover Panel -->
        <div v-if="isTakenOverByCurrentUser" class="border-t bg-blue-50 p-4">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="flex items-center space-x-2 rtl:space-x-reverse">
              <UserCheck class="h-4 w-4 text-blue-600" />
              <span class="text-sm font-medium text-blue-800">{{
                $t("conversations.detail.youAreHandling")
              }}</span>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" class="min-h-11 sm:min-h-0" @click="endTakeover">
                {{ $t("conversations.detail.releaseConversation") }}
              </Button>
              <Button
                variant="outline"
                size="sm"
                class="min-h-11 sm:min-h-0"
                @click="showCloseDialog = true"
              >
                {{ $t("conversations.detail.closeConversation") }}
              </Button>
            </div>
          </div>
        </div>

        <!-- Pending Human Panel (Playground Mode) -->
        <div v-if="isPlaygroundMode && isPendingHuman" class="border-t bg-amber-50 p-4">
          <div class="space-y-4">
            <div class="flex items-start space-x-3 rtl:space-x-reverse">
              <AlertCircle class="h-5 w-5 text-amber-600 flex-shrink-0 mt-0.5" />
              <div class="flex-1">
                <p class="text-sm font-medium text-amber-900">
                  {{ $t("conversations.pendingHuman.notConfident") }}
                </p>
                <p class="text-sm text-amber-700 mt-1">
                  {{ $t("conversations.pendingHuman.handedOff") }}
                </p>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" @click="resetConversation">
                <RefreshCw class="h-4 w-4 me-2" />
                {{ $t("conversations.pendingHuman.startNew") }}
              </Button>
              <Button
                v-if="conversation?.playbook_id"
                variant="outline"
                size="sm"
                @click="navigateToPlaybook"
              >
                <BookOpen class="h-4 w-4 me-2" />
                {{ $t("conversations.pendingHuman.editPlaybook") }}
              </Button>
              <Button v-else variant="outline" size="sm" @click="navigateToPlaybook">
                <BookOpen class="h-4 w-4 me-2" />
                {{ $t("conversations.pendingHuman.editPlaybooks") }}
              </Button>
            </div>
          </div>
        </div>

        <!-- Pending Human Panel: handoff summary + take over -->
        <div v-if="!isPlaygroundMode && isPendingHuman" class="border-t bg-amber-50 p-4">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div class="flex items-start space-x-3 min-w-0 rtl:space-x-reverse">
              <AlertCircle class="h-5 w-5 text-amber-600 flex-shrink-0 mt-0.5" />
              <div class="min-w-0">
                <p class="text-sm font-medium text-amber-900">
                  {{ $t("conversations.pendingHuman.needsHuman") }}
                </p>
                <p class="text-sm text-amber-700 mt-1">
                  {{ conversationSummary || $t("conversations.pendingHuman.summaryPending") }}
                </p>
              </div>
            </div>
            <Button
              size="sm"
              class="flex-shrink-0 w-full sm:w-auto min-h-11 sm:min-h-0"
              data-testid="pending-human-take-over"
              @click="takeOverConversation"
            >
              <UserCheck class="h-4 w-4 me-2" />
              {{ $t("conversations.detail.takeOver") }}
            </Button>
          </div>
        </div>

        <!-- Message Input (playground mode or when conversation is taken over by current user) -->
        <div
          v-if="(isPlaygroundMode && !isPendingHuman) || isTakenOverByCurrentUser"
          class="border-t p-4 pb-[max(1rem,env(safe-area-inset-bottom))] bg-background"
        >
          <ReplyWindow
            v-if="conversation && !isPlaygroundMode"
            v-model:closed="isReplyWindowClosed"
            :conversation-id="conversation.id"
            :expires-at="conversation.reply_window_expires_at"
            :can-send="isTakenOverByCurrentUser"
          />
          <ComposerAttachments
            v-if="conversation && !isPlaygroundMode"
            ref="composerAttachments"
            v-model="pendingAttachments"
            :conversation-id="conversation.id"
          />
          <div
            v-if="showsReplyTranslation"
            class="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-muted"
            data-testid="composer-translation"
          >
            <Languages class="h-3 w-3" aria-hidden="true" />
            <span>
              {{
                $t("conversations.translation.replySentIn", {
                  language: languageName(replyTargetLanguage, locale),
                })
              }}
            </span>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              class="underline underline-offset-2 hover:text-foreground focus-visible:outline focus-visible:outline-2"
              :aria-expanded="showReplyTargetPicker"
              aria-controls="composer-translation-target"
              @click="showReplyTargetPicker = !showReplyTargetPicker"
            >
              {{ $t("conversations.translation.changeLanguage") }}
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              class="underline underline-offset-2 hover:text-foreground focus-visible:outline focus-visible:outline-2 disabled:opacity-50 disabled:no-underline"
              data-testid="composer-send-untranslated"
              :disabled="!canSendMessage"
              @click="sendMessage({ translate: false })"
            >
              {{ $t("conversations.translation.sendWithoutTranslating") }}
            </button>
          </div>
          <div
            v-if="showsReplyTranslation && showReplyTargetPicker"
            id="composer-translation-target"
            class="mb-2 max-w-xs"
          >
            <LanguageSelect
              :model-value="replyTargetLanguage"
              :label="$t('conversations.translation.targetLanguage')"
              @update:model-value="onReplyTargetSelected"
            />
          </div>
          <form class="flex gap-2 md:gap-3" @submit.prevent="sendMessage()">
            <Button
              v-if="conversation && !isPlaygroundMode"
              type="button"
              variant="ghost"
              size="icon"
              class="flex-shrink-0"
              data-testid="composer-attach"
              :tooltip="$t('conversations.attachment.attach')"
              :disabled="isReplyWindowClosed || pendingAttachments.length >= MAX_COMPOSER_FILES"
              @click="composerAttachments?.open()"
            >
              <Paperclip class="h-4 w-4" />
            </Button>
            <Input
              v-model="newMessage"
              :placeholder="
                isPlaygroundMode
                  ? $t('conversations.detail.sendTestMessage')
                  : isReplyWindowClosed
                    ? $t('conversations.replyWindow.composerClosed')
                    : $t('conversations.detail.sendMessage')
              "
              class="flex-1 max-md:!text-base"
              :disabled="(isPlaygroundMode && !conversation) || isReplyWindowClosed"
              @keyup.enter="sendMessage()"
            />
            <Button
              type="submit"
              :loading="isSendingMessage"
              :tooltip="$t('conversations.detail.sendMessage')"
              :disabled="!canSendMessage"
            >
              <Send class="h-4 w-4" />
            </Button>
          </form>
        </div>
      </div>

      <!-- Right Side: Context Panel (defined once, rendered inline on lg+ and in a Sheet below lg) -->
      <DefinePanel>
        <div class="p-4 lg:p-6 space-y-6">
          <!-- Playground Mode Panels -->
          <template v-if="isPlaygroundMode">
            <!-- Orchestrator Status -->
            <Card>
              <CardHeader>
                <CardTitle class="text-base flex items-center">
                  <Activity class="h-4 w-4 me-2" />
                  {{ $t("conversations.orchestrator.title") }}
                </CardTitle>
              </CardHeader>
              <CardContent class="space-y-3 text-sm">
                <div class="flex justify-between">
                  <span class="text-neutral-muted">{{
                    $t("conversations.orchestrator.status")
                  }}</span>
                  <Badge :variant="orchestratorStatus === 'processing' ? 'default' : 'secondary'">
                    {{ orchestratorStatus }}
                  </Badge>
                </div>
                <div class="flex justify-between">
                  <span class="text-neutral-muted">{{
                    $t("conversations.orchestrator.lastCheck")
                  }}</span>
                  <span>{{ lastOrchestratorCheck || $t("conversations.orchestrator.never") }}</span>
                </div>
                <div class="flex justify-between">
                  <span class="text-neutral-muted">{{
                    $t("conversations.orchestrator.messages")
                  }}</span>
                  <span>{{ messages.length }}</span>
                </div>
                <div class="flex justify-between">
                  <span class="text-neutral-muted">{{
                    $t("conversations.orchestrator.needsProcessing")
                  }}</span>
                  <span>{{ conversation?.needs_processing }}</span>
                </div>
              </CardContent>
            </Card>

            <!-- Test Scenarios -->
            <Card>
              <CardHeader>
                <CardTitle class="text-base">
                  {{ $t("conversations.testScenarios.title") }}
                </CardTitle>
              </CardHeader>
              <CardContent class="space-y-2">
                <Button
                  variant="outline"
                  size="sm"
                  class="w-full justify-start"
                  @click="sendQuickMessage('What are your business hours?')"
                >
                  <Clock class="h-4 w-4 me-2" />
                  {{ $t("conversations.testScenarios.askAboutHours") }}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  class="w-full justify-start"
                  @click="sendQuickMessage('I need help with my account')"
                >
                  <HelpCircle class="h-4 w-4 me-2" />
                  {{ $t("conversations.testScenarios.requestSupport") }}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  class="w-full justify-start"
                  @click="sendQuickMessage('I want to cancel my subscription')"
                >
                  <DollarSign class="h-4 w-4 me-2" />
                  {{ $t("conversations.testScenarios.cancelSubscription") }}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  class="w-full justify-start"
                  @click="sendQuickMessage('I want to speak to a human')"
                >
                  <UserCheck class="h-4 w-4 me-2" />
                  {{ $t("conversations.testScenarios.requestHuman") }}
                </Button>
              </CardContent>
            </Card>

            <!-- Testing Tips -->
            <Card>
              <CardHeader>
                <CardTitle class="text-base">
                  {{ $t("conversations.testingTips.title") }}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ul class="text-sm space-y-2 text-neutral-muted">
                  <li class="flex items-start">
                    <Info class="h-3 w-3 me-2 mt-0.5 flex-shrink-0" />
                    <span>{{ $t("conversations.testingTips.tip1") }}</span>
                  </li>
                  <li class="flex items-start">
                    <Info class="h-3 w-3 me-2 mt-0.5 flex-shrink-0" />
                    <span>{{ $t("conversations.testingTips.tip2") }}</span>
                  </li>
                  <li class="flex items-start">
                    <Info class="h-3 w-3 me-2 mt-0.5 flex-shrink-0" />
                    <span>{{ $t("conversations.testingTips.tip3") }}</span>
                  </li>
                </ul>
              </CardContent>
            </Card>
          </template>

          <!-- Regular Conversation Panels -->
          <template v-else>
            <!-- Customer Information -->
            <Card>
              <CardHeader>
                <CardTitle class="text-base">
                  {{ $t("conversations.customerInfo.title") }}
                </CardTitle>
              </CardHeader>
              <CardContent class="space-y-3">
                <button
                  type="button"
                  class="flex items-center space-x-3 w-full text-start rounded-md -m-1 p-1 hover:bg-background-secondary transition-colors disabled:cursor-default disabled:hover:bg-transparent rtl:space-x-reverse"
                  :disabled="!customerDisplay.id"
                  @click="viewCustomer"
                >
                  <div
                    class="w-10 h-10 bg-primary/10 rounded-full flex items-center justify-center overflow-hidden flex-shrink-0"
                  >
                    <img
                      v-if="customerDisplay.avatarUrl"
                      :src="customerDisplay.avatarUrl"
                      :alt="customerDisplay.name"
                      class="w-full h-full object-cover"
                    />
                    <span v-else class="text-sm font-medium text-primary">{{
                      customerDisplay.initial
                    }}</span>
                  </div>
                  <div class="min-w-0">
                    <div class="font-medium truncate">{{ customerDisplay.name }}</div>
                    <div v-if="customerDisplay.handle" class="text-sm text-neutral-muted truncate">
                      {{ customerDisplay.handle }}
                    </div>
                  </div>
                </button>
                <div class="space-y-2 text-sm">
                  <div class="flex justify-between gap-2">
                    <span class="text-neutral-muted">{{
                      $t("conversations.customerInfo.channel")
                    }}</span>
                    <span class="flex items-center gap-1.5 min-w-0">
                      <component
                        :is="getChannelIcon(conversation?.channel)"
                        class="h-3.5 w-3.5 flex-shrink-0"
                      />
                      <span class="truncate">{{ getChannelLabel(conversation?.channel) }}</span>
                    </span>
                  </div>
                  <div v-if="customerDisplay.email" class="flex justify-between gap-2">
                    <span class="text-neutral-muted">{{
                      $t("conversations.customerInfo.email")
                    }}</span>
                    <span class="truncate">{{ customerDisplay.email }}</span>
                  </div>
                  <div v-if="customerDisplay.phone" class="flex justify-between gap-2">
                    <span class="text-neutral-muted">{{
                      $t("conversations.customerInfo.phone")
                    }}</span>
                    <span class="truncate">{{ customerDisplay.phone }}</span>
                  </div>
                  <div v-if="customerDisplay.firstSeenAt" class="flex justify-between gap-2">
                    <span class="text-neutral-muted">{{
                      $t("conversations.customerInfo.firstSeen")
                    }}</span>
                    <span>{{ formatDateTime(customerDisplay.firstSeenAt) }}</span>
                  </div>
                  <div class="flex justify-between gap-2">
                    <span class="text-neutral-muted">{{
                      $t("conversations.customerInfo.status")
                    }}</span>
                    <span>{{ conversation?.status }}</span>
                  </div>
                </div>
              </CardContent>
            </Card>

            <!-- Conversation Details -->
            <Card>
              <CardHeader>
                <CardTitle class="text-base">
                  {{ $t("conversations.conversationDetails.title") }}
                </CardTitle>
              </CardHeader>
              <CardContent class="space-y-3 text-sm">
                <div class="flex justify-between">
                  <span class="text-neutral-muted">{{
                    $t("conversations.conversationDetails.status")
                  }}</span>
                  <span>{{ formatStatus(conversation?.status) }}</span>
                </div>
                <div class="flex justify-between">
                  <span class="text-neutral-muted">{{
                    $t("conversations.conversationDetails.messages")
                  }}</span>
                  <span>{{ conversation?.messages?.length }}</span>
                </div>
                <div class="flex justify-between">
                  <span class="text-neutral-muted">{{
                    $t("conversations.conversationDetails.created")
                  }}</span>
                  <span>{{ formatDateTime(conversation?.created_at) }}</span>
                </div>
                <div class="flex justify-between">
                  <span class="text-neutral-muted">{{
                    $t("conversations.conversationDetails.updated")
                  }}</span>
                  <span>{{ formatDateTime(conversation?.updated_at) }}</span>
                </div>
                <!-- Legal Hold Toggle -->
                <div class="flex items-center justify-between pt-2 border-t mt-2">
                  <div class="flex items-center gap-2">
                    <Lock v-if="conversation?.legal_hold" class="h-4 w-4 text-amber-500" />
                    <span class="text-neutral-muted">{{
                      $t("conversations.conversationDetails.legalHold")
                    }}</span>
                  </div>
                  <Switch
                    :model-value="conversation?.legal_hold ?? false"
                    :disabled="isUpdatingLegalHold || legalHoldRemovalLocked"
                    @update:model-value="toggleLegalHold"
                  />
                </div>
                <p v-if="conversation?.legal_hold" class="text-xs text-amber-600">
                  {{ $t("conversations.conversationDetails.legalHoldNotice") }}
                </p>
                <p v-if="legalHoldRemovalLocked" class="text-xs text-neutral-muted">
                  {{ $t("conversations.conversationDetails.legalHoldAdminOnly") }}
                </p>
              </CardContent>
            </Card>

            <!-- Previous Conversations -->
            <Card>
              <CardHeader>
                <CardTitle class="text-base">
                  {{ $t("conversations.previousConversations.title") }}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div v-if="previousConversations.length === 0" class="text-sm text-neutral-muted">
                  {{ $t("conversations.previousConversations.none") }}
                </div>
                <div v-else class="space-y-3">
                  <div
                    v-for="prevConv in previousConversations"
                    :key="prevConv.id"
                    class="p-3 border rounded-md hover:bg-background-secondary cursor-pointer"
                    @click="viewConversation(prevConv.id)"
                  >
                    <div class="text-sm font-medium">
                      {{ prevConv.subject || prevConv.title }}
                    </div>
                    <div class="text-xs text-neutral-muted">
                      {{ formatDateTime(prevConv.createdAt || prevConv.date) }} •
                      {{ prevConv.status || $t("conversations.status.unknown") }}
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>

            <!-- Related Documents -->
            <Card v-if="relatedDocuments.length > 0">
              <CardHeader>
                <CardTitle class="text-base">
                  {{ $t("conversations.relatedDocuments.title") }}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div class="space-y-2">
                  <NuxtLink
                    v-for="article in relatedDocuments"
                    :key="article.id"
                    :to="`/documents/${article.id}`"
                    class="block p-2 border rounded text-sm hover:bg-background-secondary"
                  >
                    <div class="font-medium truncate">
                      {{ article.title }}
                    </div>
                  </NuxtLink>
                </div>
              </CardContent>
            </Card>
          </template>
        </div>
      </DefinePanel>
      <div class="hidden lg:block lg:w-80 border-s bg-background-tertiary overflow-y-auto">
        <ReusePanel />
      </div>
    </div>

    <!-- Details Sheet (below lg) -->
    <Sheet :open="showDetailsSheet" side="right" size="sm" @update:open="showDetailsSheet = $event">
      <SheetHeader @close="showDetailsSheet = false">
        <SheetTitle>{{ $t("conversations.detail.details") }}</SheetTitle>
      </SheetHeader>
      <SheetContent class="!p-0 bg-background-tertiary">
        <ReusePanel />
      </SheetContent>
    </Sheet>

    <!-- Release Dialog -->
    <Dialog v-model:open="showReleaseDialog">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{{ $t("conversations.releaseDialog.title") }}</DialogTitle>
          <DialogDescription>
            {{ $t("conversations.releaseDialog.description") }}
          </DialogDescription>
        </DialogHeader>
        <div class="space-y-4 py-4">
          <div class="flex items-start space-x-3 rtl:space-x-reverse">
            <input id="release-ai" v-model="releaseMode" type="radio" value="ai" class="mt-1" />
            <label for="release-ai" class="flex-1 cursor-pointer">
              <div class="font-medium">{{ $t("conversations.releaseDialog.returnToAi") }}</div>
              <div class="text-sm text-neutral-muted">
                {{ $t("conversations.releaseDialog.returnToAiDescription") }}
              </div>
            </label>
          </div>
          <div class="flex items-start space-x-3 rtl:space-x-reverse">
            <input
              id="release-queue"
              v-model="releaseMode"
              type="radio"
              value="queue"
              class="mt-1"
            />
            <label for="release-queue" class="flex-1 cursor-pointer">
              <div class="font-medium">{{ $t("conversations.releaseDialog.returnToQueue") }}</div>
              <div class="text-sm text-neutral-muted">
                {{ $t("conversations.releaseDialog.returnToQueueDescription") }}
              </div>
            </label>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="showReleaseDialog = false">
            {{ $t("common.cancel") }}
          </Button>
          <Button @click="confirmRelease"> {{ $t("conversations.releaseDialog.release") }} </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- Close Dialog -->
    <Dialog v-model:open="showCloseDialog">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{{ $t("conversations.closeDialog.title") }}</DialogTitle>
          <DialogDescription>
            {{ $t("conversations.closeDialog.description") }}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" @click="showCloseDialog = false">
            {{ $t("common.cancel") }}
          </Button>
          <Button @click="confirmClose"> {{ $t("conversations.closeDialog.confirm") }} </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- AI Suggest Playbook Edits Dialog -->
    <SuggestEditsDialog
      v-if="conversation?.playbook_id"
      v-model:open="showSuggestDialog"
      :playbook-id="conversation.playbook_id"
      :conversation-id="conversation.id"
      @applied="handleSuggestionApplied"
    />

    <!-- Save an AI reply as a test case (D7-12) -->
    <SaveTestCaseDialog v-model:open="showSaveAsTest" :target="saveAsTestTarget" />

    <!-- AI Suggest Knowledge Edits Dialog (D3-6) -->
    <SuggestKnowledgeDialog
      v-if="conversation"
      v-model:open="showKnowledgeDialog"
      :conversation-id="conversation.id"
      @applied="handleKnowledgeApplied"
    />

    <!-- Playground: confirm before actions reach the real store -->
    <ConfirmDialog
      v-if="isPlaygroundMode"
      v-model:open="showLiveStoreConfirm"
      :title="$t('conversations.detail.liveStoreConfirmTitle')"
      :description="$t('conversations.detail.liveStoreConfirmDescription')"
      :confirm-text="$t('conversations.detail.liveStoreConfirm')"
      :destructive="true"
      :loading="isSwitchingActionMode"
      @confirm="setActionMode(false)"
    />
  </div>
</template>

<script setup lang="ts">
import { logger } from "@/utils/logger";
import {
  ArrowLeft,
  UserCheck,
  MessageSquare,
  Clock,
  Send,
  AlertTriangle,
  Hourglass,
  AlertCircle,
  Circle,
  CheckCircle,
  XCircle,
  ShieldAlert,
  X,
  RefreshCw,
  Bot,
  Activity,
  HelpCircle,
  DollarSign,
  Info,
  ThumbsUp,
  ThumbsDown,
  BookOpen,
  Lock,
  FileText,
  FileSpreadsheet,
  FileCheck,
  Braces,
  Sparkles,
  MoreHorizontal,
  PanelRight,
  FlaskConical,
  Zap,
  Paperclip,
  Languages,
} from "lucide-vue-next";
import { createReusableTemplate, useMediaQuery } from "@vueuse/core";
import { TRPCClientError } from "@trpc/client";
import { HayApi } from "@/utils/api";
import SpamBanner from "@/components/conversations/SpamBanner.vue";
import ProductCaseBanner, {
  type ProductCase,
  type ProductCaseForward,
} from "@/components/conversations/ProductCaseBanner.vue";
import {
  getCustomerChannelInfo,
  getCustomerDisplayName,
  getCustomerInitial,
} from "@/utils/customer";
import { getChannelIcon, getChannelLabel } from "@/utils/channel";
import { MessageType, type Message } from "~/types/message";
import { parseUTCDate } from "~/utils/date";
import type { AssignedUser } from "@/composables/useConversationTakeover";
import type { RouterOutputs } from "@/types/trpc";
import type { ComposerAttachmentItem } from "@/components/conversations/ComposerAttachments.vue";
import { useMessageTranslations } from "@/composables/useMessageTranslations";
import { useConversationTextTranslations } from "@/composables/useTextTranslations";
import { isLanguageCode, languageName, type LanguageCode } from "@/utils/languages";

// i18n
const { t, locale } = useI18n();
const { formatDateTime } = useOrgDateTime();

/** Raw conversation payload as returned by the conversations.get / create procedures. */
type ConversationGetOutput = RouterOutputs["conversations"]["get"];
/** A message element as returned by the server. */
type ServerMessage = NonNullable<ConversationGetOutput["messages"]>[number];

/**
 * Message shape used for rendering in this page. It is a superset of the server
 * message (so API results assign directly) plus the client-only optimistic
 * fields (`deliveryState`, `errorMessage`, `timestamp`) used to show pending /
 * failed bubbles before the server confirms delivery.
 */
interface DisplayMessage {
  id: string;
  content: string;
  type: MessageType | string;
  sender?: string | null;
  created_at?: string | Date;
  updated_at?: string | Date;
  conversation_id?: string;
  status?: string;
  deliveryState?: "pending" | "sent" | "failed" | "queued" | "blocked";
  errorMessage?: string;
  /** Duplicate of `created_at`; retained for compatibility with older payloads. */
  timestamp?: string | Date;
  metadata?: ServerMessage["metadata"];
  attachments?: ServerMessage["attachments"];
  providerStatus?: ServerMessage["providerStatus"];
  providerError?: ServerMessage["providerError"];
  /** Team-facing text by language; `content` is always what the customer saw. */
  translations?: Partial<Record<LanguageCode, string>> | null;
  /** Language of `content`. */
  detectedLanguage?: string | null;
}

/** Full conversation as consumed by this page (messages widened to {@link DisplayMessage}). */
type ConversationDetail = Omit<ConversationGetOutput, "messages"> & {
  messages?: DisplayMessage[];
};

/** Payload received over the WebSocket `message` event. */
interface MessageEventPayload {
  /** Conversation this message belongs to. Dashboard clients receive messages
   * for ALL org conversations, so this is used to filter to the open thread. */
  conversationId?: string;
  data?: {
    id: string;
    content: string;
    type: MessageType | string;
    timestamp?: string;
    metadata?: ServerMessage["metadata"];
    attachments?: ServerMessage["attachments"];
    status?: string;
    translations?: Partial<Record<LanguageCode, string>> | null;
    detectedLanguage?: string | null;
  };
}

/** Payload received over conversation status / approval / block WebSocket events. */
interface ConversationEventPayload {
  conversationId?: string;
  processingPhase?: string;
}

/** Payload received over the `message_status_updated` WebSocket event. */
interface MessageStatusEventPayload {
  conversationId?: string;
  messageId?: string;
  providerStatus?: ServerMessage["providerStatus"];
  providerError?: ServerMessage["providerError"];
}

const isMessageEventPayload = (value: unknown): value is MessageEventPayload =>
  typeof value === "object" && value !== null;

/** The slice of the `conversation_updated` WebSocket payload this page reads. */
interface ReplyWindowPayload {
  id?: string;
  reply_window_expires_at?: ConversationDetail["reply_window_expires_at"];
  metadata?: Record<string, unknown> | null;
}

const isReplyWindowPayload = (value: unknown): value is ReplyWindowPayload =>
  typeof value === "object" && value !== null;

const isConversationEventPayload = (value: unknown): value is ConversationEventPayload =>
  typeof value === "object" && value !== null;

const isMessageStatusEventPayload = (value: unknown): value is MessageStatusEventPayload =>
  typeof value === "object" && value !== null;

/** `message_media_updated`: the vision pass or scan changed a message's files (D8-11). */
interface MessageMediaEventPayload {
  conversationId?: string;
  messageId?: string;
  attachments?: Message["attachments"];
}

const isMessageMediaEventPayload = (value: unknown): value is MessageMediaEventPayload =>
  typeof value === "object" && value !== null;

/** Extract a human-readable error message from an unknown thrown value. */
const getErrorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof TRPCClientError) {
    const data: unknown = error.data;
    const dataMessage =
      typeof data === "object" &&
      data !== null &&
      typeof (data as Record<string, unknown>).message === "string"
        ? ((data as Record<string, unknown>).message as string)
        : undefined;
    return error.message || dataMessage || fallback;
  }
  if (error instanceof Error) {
    return error.message || fallback;
  }
  return fallback;
};

interface PreviousConversation {
  id: string;
  title: string;
  date: string;
  subject?: string;
  createdAt?: string;
  status?: string;
}

interface RelatedDocument {
  id: string;
  title: string;
  url: string;
  snippet: string;
  category?: string;
}

// Get conversation ID from route
const route = useRoute();
const routeId = route.params["id"] as string;

// Detect playground mode (similar to playbooks detecting "new")
const isPlaygroundMode = computed(() => routeId === "playground");

// Conversation ID - will be set after creating playground conversation
const conversationId = ref<string>(routeId);

// Reactive state
const loading = ref(true);
const humanTakeover = ref(false);
const isTyping = ref(false);
const newMessage = ref("");
// D8-16: files a person adds to their reply (uploaded as soon as picked)
const MAX_COMPOSER_FILES = 10;
const pendingAttachments = ref<ComposerAttachmentItem[]>([]);
const composerAttachments = ref<{ open: () => void }>();
const readyAttachments = computed(() =>
  pendingAttachments.value.flatMap((item) => (item.attachment ? [item.attachment] : [])),
);
const isUploadingAttachments = computed(() =>
  pendingAttachments.value.some((item) => !item.attachment),
);
const messagesContainer = ref<HTMLElement>();
// Deep link from the feedback page: /conversations/:id?message=<messageId>
const highlightedMessageId = computed(() =>
  typeof route.query.message === "string" ? route.query.message : null,
);

// Context panel: one template, rendered inline on lg+ and inside a Sheet below lg
const [DefinePanel, ReusePanel] = createReusableTemplate();
const showDetailsSheet = ref(false);
// Typed in script: a `|` in a template expression parses as a Vue 2 filter
const conversationMetadata = computed(
  () => conversation.value?.metadata as Record<string, unknown> | null | undefined,
);
// The inline panel returns at lg; a sheet left open would duplicate it
const isDesktopPanel = useMediaQuery("(min-width: 1024px)");
watch(isDesktopPanel, (desktop) => {
  if (desktop) showDetailsSheet.value = false;
});

// Playground-specific state
const isResetting = ref(false);
const isExporting = ref(false);
const messagesLoading = ref(false);
const isAgentTyping = ref(false);
const orchestratorStatus = ref("idle");
const lastOrchestratorCheck = ref("");
const processingCount = ref(0);
const messages = ref<DisplayMessage[]>([]);

// Full conversation returned by the API (get / create procedures share this shape)
const conversation = ref<ConversationDetail | null>(null);

// Dev-only: copy the raw conversation payload (messages incl. metadata) as JSON.
// Hidden outside localhost — it exposes internal diagnostics wholesale.
const isLocalhost = computed(
  () => import.meta.client && ["localhost", "127.0.0.1"].includes(window.location.hostname),
);

const copyConversationJson = async () => {
  const toast = useToast();
  const payload = {
    conversationId: conversationId.value,
    conversation: conversation.value,
    // Playground mode accumulates messages locally; regular mode keeps them on
    // the conversation object. Include both views so the dump is always complete.
    messages: isPlaygroundMode.value ? messages.value : conversation.value?.messages,
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    toast.success(t("common.success"), "Conversation JSON copied to clipboard");
  } catch {
    toast.error(t("common.error"), "Could not copy to clipboard");
  }
};

const previousConversations = ref<PreviousConversation[]>([]);
const relatedDocuments = ref<RelatedDocument[]>([]);

// Derived customer info for the "Customer Information" panel. The conversation
// payload already includes the full customer; we just surface it nicely.
const customer = computed(() => conversation.value?.customer ?? null);

const customerChannelInfo = computed(() =>
  getCustomerChannelInfo(customer.value, conversation.value?.channel),
);

const customerDisplay = computed(() => {
  const c = customer.value;
  const channel = conversation.value?.channel ?? null;
  const info = customerChannelInfo.value;
  return {
    id: c?.id ?? null,
    name: getCustomerDisplayName(c, channel),
    initial: getCustomerInitial(c, channel),
    handle: info.handle ? `@${info.handle}` : null,
    avatarUrl: info.avatarUrl,
    email: c?.email ?? null,
    phone: c?.phone ?? null,
    firstSeenAt: info.firstSeenAt,
  };
});

// Navigate to the (unlisted) customer profile page.
const viewCustomer = () => {
  if (customerDisplay.value.id) {
    navigateTo(`/customers/${customerDisplay.value.id}`);
  }
};

// Load the customer's other conversations for the "Previous Conversations" panel.
const fetchPreviousConversations = async (customerId: string) => {
  try {
    const rows = await HayApi.conversations.byCustomer.query({ customerId });
    previousConversations.value = rows
      .filter((r) => r.id !== conversationId.value)
      .map((r) => ({
        id: r.id,
        title: r.title || t("conversations.untitled"),
        subject: r.title || t("conversations.untitled"),
        date: r.lastMessageAt || r.createdAt || "",
        createdAt: r.createdAt || undefined,
        status: r.status,
      }));
  } catch {
    previousConversations.value = [];
  }
};

// Takeover state
const { useUserStore } = await import("@/stores/user");
const userStore = useUserStore();
const currentUserId = computed(() => userStore.user?.id);
const assignedUser = ref<AssignedUser | null>(null);
const showReleaseDialog = ref(false);
const showCloseDialog = ref(false);
const releaseMode = ref<"ai" | "queue">("queue");
const isUpdatingLegalHold = ref(false);

// Set by <ReplyWindow> when the channel's reply window has closed (D13-2).
const isReplyWindowClosed = ref(false);

// Check if conversation is taken over by current user
const isTakenOverByCurrentUser = computed(() => {
  return (
    conversation.value?.status === "human-took-over" &&
    assignedUser.value?.id === currentUserId.value
  );
});

// Test mode (Require Approval) is the organization's setting
const isTestMode = computed(
  () => conversation.value?.organization?.settings?.testModeDefault ?? false,
);

// Check if conversation status is pending-human (needs human attention)
const isPendingHuman = computed(() => {
  return conversation.value?.status === "pending-human";
});

// Avatar URLs passed to message bubbles: the assistant's avatar for BotAgent
// messages, the assigned human's avatar for HumanAgent messages.
const botAvatarUrl = computed<string | null>(
  () => conversation.value?.organization?.assistantAvatarUrl ?? null,
);
const humanAvatarUrl = computed<string | null>(() => assignedUser.value?.avatarUrl ?? null);

// Multilingual inbox: messages are shown in the team member's translation language,
// and their replies are translated into the customer's language before sending.
// Off by default: without a profile language, a conversation in another language
// offers to translate just this conversation, then to always translate.
const conversationOnlyLanguage = ref<LanguageCode | null>(null);
const translationLanguage = computed<LanguageCode | null>(
  () => userStore.user?.translationLanguage ?? conversationOnlyLanguage.value,
);
const { translationFor, isTranslating } = useMessageTranslations(
  () => (isPlaygroundMode.value ? null : conversation.value?.id),
  () => (isPlaygroundMode.value ? null : conversation.value?.messages),
  { language: translationLanguage },
);

// The title, and the hand-off summary while it is shown, in the reader's language too.
const { textFor: conversationTextFor } = useConversationTextTranslations(
  () => (isPlaygroundMode.value || !conversation.value ? [] : [conversation.value]),
  ["title"],
  translationLanguage,
);
useConversationTextTranslations(
  () =>
    !isPlaygroundMode.value && isPendingHuman.value && conversation.value
      ? [conversation.value]
      : [],
  ["summary"],
  translationLanguage,
);
const conversationTitle = computed(() =>
  conversation.value ? conversationTextFor(conversation.value, "title") : null,
);
const conversationSummary = computed(() =>
  conversation.value ? conversationTextFor(conversation.value, "summary") : null,
);

/**
 * The customer's language: their latest detected message, else the conversation's,
 * else the organization's default (what the AI replies in).
 */
const customerLanguage = computed<string | null>(() => {
  if (isPlaygroundMode.value) return null;
  const list = conversation.value?.messages ?? [];
  for (let index = list.length - 1; index >= 0; index--) {
    const message = list[index];
    if (message?.type === MessageType.CUSTOMER && message.detectedLanguage) {
      return message.detectedLanguage;
    }
  }
  return conversation.value?.language ?? conversation.value?.organization?.defaultLanguage ?? null;
});

/** The language the customer writes in (detected or set), not the organization's default. */
const conversationLanguage = computed<LanguageCode | null>(() => {
  if (isPlaygroundMode.value) return null;
  const list = conversation.value?.messages ?? [];
  let code: string | null | undefined = null;
  for (let index = list.length - 1; index >= 0 && !code; index--) {
    const message = list[index];
    if (message?.type === MessageType.CUSTOMER) code = message.detectedLanguage;
  }
  const base = (code ?? conversation.value?.language ?? "").split("-")[0];
  return isLanguageCode(base) ? base : null;
});
/** The dashboard's interface language, as a translation language. */
const interfaceLanguage = computed<LanguageCode | null>(() => {
  const base = String(locale.value).split("-")[0];
  return isLanguageCode(base) ? base : null;
});
const translationOfferDismissed = ref(false);
// "Not now" on always translating holds for the session, not just this conversation.
const automaticTranslationDeclined = useState("automatic-translation-declined", () => false);
const translationOfferStep = computed<"offer" | "automatic" | null>(() => {
  if (userStore.user?.translationLanguage || translationOfferDismissed.value) return null;
  if (conversationOnlyLanguage.value) {
    return automaticTranslationDeclined.value ? null : "automatic";
  }
  const language = conversationLanguage.value;
  return language && interfaceLanguage.value && language !== interfaceLanguage.value
    ? "offer"
    : null;
});
const dismissTranslationOffer = () => {
  if (translationOfferStep.value === "automatic") automaticTranslationDeclined.value = true;
  translationOfferDismissed.value = true;
};

/** A language the team member picked for their replies in this conversation. */
const replyTargetOverride = ref<LanguageCode | null>(null);
const showReplyTargetPicker = ref(false);
const replyTargetLanguage = computed(() => replyTargetOverride.value ?? customerLanguage.value);
const showsReplyTranslation = computed(
  () =>
    !isPlaygroundMode.value &&
    isTakenOverByCurrentUser.value &&
    !!translationLanguage.value &&
    !!replyTargetLanguage.value &&
    (replyTargetOverride.value !== null || replyTargetLanguage.value !== translationLanguage.value),
);
const onReplyTargetSelected = (code: string | null) => {
  replyTargetOverride.value = isLanguageCode(code) ? code : null;
  showReplyTargetPicker.value = false;
};

// Message types that render a sender header + timestamp.
const TIMESTAMP_GROUP_TYPES: string[] = [
  MessageType.CUSTOMER,
  MessageType.BOT_AGENT,
  MessageType.HUMAN_AGENT,
];

const isSameMinute = (
  a: DisplayMessage["created_at"],
  b: DisplayMessage["created_at"],
): boolean => {
  const da = parseUTCDate(a);
  const db = parseUTCDate(b);
  if (!da || !db) return false;
  return Math.floor(da.getTime() / 60000) === Math.floor(db.getTime() / 60000);
};

/**
 * Whether a message should render its timestamp. Consecutive messages from the
 * same author within the same minute are collapsed so only the LAST one shows a
 * timestamp; a different author or a new minute starts a fresh timestamp.
 */
const shouldShowTimestamp = (list: DisplayMessage[] | undefined, index: number): boolean => {
  if (!list) return true;
  const current = list[index];
  if (!current || !TIMESTAMP_GROUP_TYPES.includes(current.type as string)) return true;

  // Look ahead to the next message that also renders a header.
  for (let i = index + 1; i < list.length; i++) {
    const next = list[i];
    if (!TIMESTAMP_GROUP_TYPES.includes(next.type as string)) continue;
    // A later message in the same author+minute run will carry the timestamp.
    return !(next.type === current.type && isSameMinute(current.created_at, next.created_at));
  }

  return true;
};

// Anyone who can manage conversations applies a hold; removing one is for admins and owners.
const legalHoldRemovalLocked = computed(
  () => Boolean(conversation.value?.legal_hold) && !userStore.isAdmin,
);

// Legal hold toggle handler
const toggleLegalHold = async (newValue: boolean) => {
  if (!conversation.value?.id || isUpdatingLegalHold.value) return;

  isUpdatingLegalHold.value = true;
  try {
    const result = await HayApi.conversations.setLegalHold.mutate({
      conversationId: conversation.value.id,
      legalHold: newValue,
    });

    if (result.success) {
      conversation.value.legal_hold = result.legalHold;
      conversation.value.legal_hold_set_at = result.legalHoldSetAt;
    }
  } catch (error) {
    console.error("Failed to update legal hold:", error);
    const { useToast } = await import("@/composables/useToast");
    const toast = useToast();
    toast.error(t("common.error"), t("conversations.toast.legalHoldFailed"));
  } finally {
    isUpdatingLegalHold.value = false;
  }
};

// Message approval handlers
const handleMessageApproved = async (messageId: string) => {
  logger.debug("Message approved:", messageId);
  // Reload conversation to get updated messages
  await fetchConversation();
};

const handleMessageBlocked = async (messageId: string) => {
  logger.debug("Message blocked:", messageId);
  // Reload conversation to get updated messages
  await fetchConversation();
};

const handleFeedbackSubmitted = () => {
  logger.debug("Feedback submitted");
  // Optional: Show toast or update UI
};

const goBack = () => {
  navigateTo("/conversations");
};

// Playground-specific functions
const exitPlayground = () => {
  const router = useRouter();
  // Testing a playbook draft (D7-5): go back to that playbook's editor.
  router.push(testedDraft.value ? `/playbooks/${testedDraft.value.playbookId}` : "/conversations");
};

const navigateToPlaybook = () => {
  const router = useRouter();
  if (conversation.value?.playbook_id) {
    router.push(`/playbooks/${conversation.value.playbook_id}`);
  } else {
    router.push("/playbooks");
  }
};

// AI suggest-edits: propose playbook improvements based on this conversation
const showSuggestDialog = ref(false);

const handleSuggestionApplied = () => {
  const toast = useToast();
  toast.success(t("suggest.appliedToast"));
  const router = useRouter();
  if (conversation.value?.playbook_id) {
    router.push(`/playbooks/${conversation.value.playbook_id}`);
  }
};

// D7-12: save an AI reply as a test case (approval edits/blocks and feedback
// decide what a good answer is, on the server).
const showSaveAsTest = ref(false);
const saveAsTestTarget = ref<{ kind: "message"; id: string } | null>(null);
const openSaveAsTest = (messageId: string) => {
  saveAsTestTarget.value = { kind: "message", id: messageId };
  showSaveAsTest.value = true;
};

// AI suggest-edits for knowledge: edit a document the AI used, or add a Q&A
const showKnowledgeDialog = ref(false);

const handleKnowledgeApplied = (documentId: string) => {
  useRouter().push(`/documents/${documentId}`);
};

// Playground action mode: writes are simulated (dry-run) unless switched to live.
const isLiveStore = computed(() => conversation.value?.metadata?.dryRun === false);

// A complete product-problem case (D8-14/15) lives on the conversation's metadata.
const productCase = computed<ProductCase | null>(() => {
  const value = (conversation.value?.metadata as Record<string, unknown> | null | undefined)
    ?.productCase;
  return value && typeof value === "object" ? (value as ProductCase) : null;
});

// Spam (D9-7): staff can flag a conversation the detector missed.
const isMarkingSpam = ref(false);
const markSpam = async () => {
  if (!conversation.value) return;
  const toast = useToast();
  isMarkingSpam.value = true;
  try {
    const { chargeKept } = await HayApi.conversations.markSpam.mutate({
      conversationId: conversation.value.id,
    });
    if (chargeKept) toast.warning(t("home.spam.markSpamChargeKept"));
    else toast.success(t("home.spam.markSpamDone"));
    await fetchConversation();
  } catch {
    toast.error(t("home.spam.actionFailed"));
  } finally {
    isMarkingSpam.value = false;
  }
};

const onProductCaseForwarded = (forward: ProductCaseForward) => {
  if (!conversation.value || !productCase.value) return;
  conversation.value.metadata = {
    ...(conversation.value.metadata ?? {}),
    productCase: { ...productCase.value, forward },
  };
};
const showLiveStoreConfirm = ref(false);
const isSwitchingActionMode = ref(false);

const toggleActionMode = () => {
  if (isLiveStore.value) {
    void setActionMode(true);
  } else {
    showLiveStoreConfirm.value = true;
  }
};

const setActionMode = async (dryRun: boolean) => {
  if (!conversation.value) return;
  try {
    isSwitchingActionMode.value = true;
    await HayApi.conversations.setDryRun.mutate({
      conversationId: conversation.value.id,
      dryRun,
    });
    conversation.value = {
      ...conversation.value,
      metadata: { ...(conversation.value.metadata ?? {}), dryRun },
    };
    showLiveStoreConfirm.value = false;
  } catch (error) {
    console.error("Failed to switch playground action mode:", error);
    useToast().error(t("common.error"), t("conversations.detail.actionModeFailed"));
  } finally {
    isSwitchingActionMode.value = false;
  }
};

// D7-5: "Test this draft" opens the playground with ?playbookId=&versionId=.
const testedDraft = computed(() => {
  const { playbookId, versionId } = route.query;
  return isPlaygroundMode.value && typeof playbookId === "string" && typeof versionId === "string"
    ? { playbookId, versionId }
    : null;
});

const createTestConversation = async () => {
  try {
    messagesLoading.value = true;

    const response = await HayApi.conversations.create.mutate({
      metadata: {
        sourceId: "playground",
        // Write actions are simulated until the user switches to the live store.
        dryRun: true,
      },
      status: "open",
      ...(testedDraft.value ? { playbookVersionOverride: testedDraft.value } : {}),
    });

    conversation.value = response;
    conversationId.value = response.id;
    messages.value = [];
  } catch (error) {
    console.error("Failed to create test conversation:", error);
    if (testedDraft.value) {
      useToast().error(t("common.error"), t("conversations.detail.testDraftFailed"));
    }
  } finally {
    messagesLoading.value = false;
  }
};

const resetConversation = async () => {
  try {
    isResetting.value = true;

    // Close current conversation if exists
    if (conversation.value) {
      await HayApi.conversations.update.mutate({
        id: conversation.value.id,
        data: { status: "closed" },
      });
    }

    // Create new conversation
    await createTestConversation();
  } catch (error) {
    console.error("Failed to reset conversation:", error);
  } finally {
    isResetting.value = false;
  }
};

const sendQuickMessage = async (message: string) => {
  newMessage.value = message;
  await sendMessage();
};

const getStatusVariant = (
  status: string | undefined,
): "default" | "secondary" | "destructive" | "outline" | undefined => {
  if (!status) return "outline";
  const variants: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
    open: "default",
    "pending-human": "destructive",
    "awaiting-approval": "outline",
    resolved: "secondary",
    unresolved: "outline",
    processing: "outline",
    closed: "secondary",
  };
  return variants[status] || "default";
};

const getStatusIcon = (status: string | undefined) => {
  if (!status) return Circle;
  const icons = {
    open: Circle,
    "pending-human": AlertTriangle,
    "awaiting-approval": Hourglass,
    resolved: CheckCircle,
    unresolved: XCircle,
    active: Circle,
    escalated: AlertTriangle,
    closed: XCircle,
  };
  return icons[status as keyof typeof icons] || Circle;
};

const formatStatus = (status: string | undefined) => {
  if (!status) return t("conversations.status.unknown");
  const keys: Record<string, string> = {
    open: "conversations.status.open",
    processing: "conversations.status.processing",
    "pending-human": "conversations.status.pendingHuman",
    "awaiting-approval": "conversations.status.awaitingApproval",
    "human-took-over": "conversations.status.humanTookOver",
    resolved: "conversations.status.resolved",
    unresolved: "conversations.status.unresolved",
    closed: "conversations.status.closed",
  };
  return keys[status] ? t(keys[status]) : status;
};

const takeOverConversation = async () => {
  const { useToast } = await import("@/composables/useToast");
  const toast = useToast();

  try {
    await HayApi.conversations.takeover.mutate({
      conversationId: conversationId.value,
    });
    humanTakeover.value = true;
    toast.success(t("conversations.toast.takenOver"), t("conversations.toast.takenOverMessage"));
    // Refresh conversation and assigned user
    await fetchConversation();
    assignedUser.value = await HayApi.conversations.getAssignedUser.query({
      conversationId: conversationId.value,
    });
  } catch (error: unknown) {
    console.error("Failed to take over conversation:", error);
    const errorMessage = getErrorMessage(error, "Failed to take over conversation");
    toast.error(t("conversations.toast.takeoverFailed"), errorMessage);
  }
};

const endTakeover = () => {
  // Show dialog to choose release mode
  showReleaseDialog.value = true;
};

const confirmRelease = async () => {
  const { useToast } = await import("@/composables/useToast");
  const toast = useToast();

  try {
    await HayApi.conversations.release.mutate({
      conversationId: conversationId.value,
      returnToMode: releaseMode.value,
    });
    humanTakeover.value = false;
    assignedUser.value = null;
    showReleaseDialog.value = false;
    const message =
      releaseMode.value === "ai"
        ? t("conversations.toast.releasedToAi")
        : t("conversations.toast.releasedToQueue");
    toast.success(t("conversations.toast.released"), message);
    // Refresh conversation to get updated status
    await fetchConversation();
  } catch (error: unknown) {
    console.error("Failed to release conversation:", error);
    const errorMessage = getErrorMessage(error, "Failed to release conversation");
    toast.error(t("conversations.toast.releaseFailed"), errorMessage);
  }
};

const confirmClose = async () => {
  const { useToast } = await import("@/composables/useToast");
  const toast = useToast();

  try {
    await HayApi.conversations.close.mutate({
      conversationId: conversationId.value,
    });
    showCloseDialog.value = false;
    toast.success(t("conversations.toast.closed"), t("conversations.toast.closedMessage"));
    // Refresh conversation to get updated status
    await fetchConversation();
  } catch (error: unknown) {
    console.error("Failed to close conversation:", error);
    const errorMessage = getErrorMessage(error, "Failed to close conversation");
    toast.error(t("conversations.toast.closeFailed"), errorMessage);
  }
};

// Track if message is being sent to prevent duplicate sends
const isSendingMessage = ref(false);

const canSendMessage = computed(
  () =>
    (!!newMessage.value.trim() || readyAttachments.value.length > 0) &&
    !isUploadingAttachments.value &&
    !isSendingMessage.value &&
    !(isPlaygroundMode.value && !conversation.value) &&
    !isReplyWindowClosed.value,
);

/** The server could not translate a reply (nothing was sent). */
const isTranslationFailure = (error: unknown): boolean =>
  error instanceof TRPCClientError && error.message === "TRANSLATION_FAILED";

/**
 * Translation options for a team reply: translate into the language the composer
 * shows, or not at all. Customer messages (playground) are never translated.
 */
const replyTranslationInput = (
  role: "user" | "assistant",
  translate: boolean,
): { translate?: boolean; targetLanguage?: LanguageCode; sourceLanguage?: LanguageCode } => {
  const source = translationLanguage.value;
  if (role !== "assistant" || !source) return {};
  // The server knows the profile's language, but not one picked for this conversation only.
  const from = userStore.user?.translationLanguage ? {} : { sourceLanguage: source };
  if (!translate) return { ...from, translate: false };
  const target = replyTargetLanguage.value;
  return showsReplyTranslation.value && isLanguageCode(target)
    ? { ...from, targetLanguage: target }
    : from;
};

const sendMessage = async (options: { translate?: boolean } = {}) => {
  const attachments = isPlaygroundMode.value ? [] : readyAttachments.value;
  if ((!newMessage.value.trim() && !attachments.length) || isSendingMessage.value) return;
  if (isUploadingAttachments.value) return;

  isSendingMessage.value = true;
  const messageContent = newMessage.value;
  newMessage.value = ""; // Clear immediately to prevent double-send
  pendingAttachments.value = [];

  // Generate temporary ID for optimistic message
  const tempId = `temp-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const role = isTakenOverByCurrentUser.value ? "assistant" : "user";
  const messageType = isTakenOverByCurrentUser.value
    ? MessageType.HUMAN_AGENT
    : MessageType.CUSTOMER;

  // Create optimistic message
  const optimisticMessage: DisplayMessage = {
    id: tempId,
    content: messageContent,
    type: messageType,
    sender: role === "assistant" ? "agent" : "customer",
    created_at: new Date().toISOString(),
    conversation_id: conversationId.value,
    updated_at: new Date().toISOString(),
    status: "approved",
    deliveryState: "pending",
    ...(attachments.length ? { attachments } : {}),
  };

  // Add optimistic message to the appropriate list
  if (isPlaygroundMode.value) {
    messages.value.push(optimisticMessage);
  } else if (conversation.value && conversation.value.messages) {
    conversation.value.messages.push(optimisticMessage);
  }

  scrollToBottom();

  try {
    // Send message via API
    const result = await HayApi.conversations.sendMessage.mutate({
      conversationId: conversationId.value,
      content: messageContent,
      role,
      ...(attachments.length ? { attachmentIds: attachments.map((a) => a.id) } : {}),
      ...replyTranslationInput(role, options.translate !== false),
    });

    // Play message sent sound
    playSound("/sounds/message-sent.mp3");

    // Update optimistic message with real ID and mark as sent
    const messagesList = isPlaygroundMode.value ? messages.value : conversation.value?.messages;
    if (messagesList) {
      const messageIndex = messagesList.findIndex((m) => m.id === tempId);
      if (messageIndex !== -1 && messagesList.some((m) => m.id === result.id)) {
        // The websocket already delivered the saved message (a translated reply's
        // content differs from what was typed, so it did not replace this one).
        messagesList.splice(messageIndex, 1);
      } else if (messageIndex !== -1) {
        // Update the message with real ID and mark as sent. A translated reply's
        // content is what the customer got; `translations` holds what was typed.
        messagesList[messageIndex] = {
          ...messagesList[messageIndex],
          id: result.id,
          content: result.content,
          translations: result.translations ?? null,
          detectedLanguage: result.detectedLanguage ?? null,
          deliveryState: "sent",
        };
      }
    }

    // Playground mode: Update orchestrator status for AI response
    if (isPlaygroundMode.value) {
      isAgentTyping.value = true;
      orchestratorStatus.value = "processing";
      processingCount.value++;
    }

    // Regular mode: Refresh messages after a short delay to get any AI response (skip if taken over)
    if (!isPlaygroundMode.value && !isTakenOverByCurrentUser.value) {
      setTimeout(() => fetchConversation(), 2000);
    }
  } catch (error: unknown) {
    console.error("Failed to send message:", error);

    const messagesList = isPlaygroundMode.value ? messages.value : conversation.value?.messages;

    // Translation failed and nothing was sent: put the reply back in the composer
    // and offer to send it as typed.
    if (isTranslationFailure(error)) {
      const messageIndex = messagesList?.findIndex((m) => m.id === tempId) ?? -1;
      if (messagesList && messageIndex !== -1) messagesList.splice(messageIndex, 1);
      if (!newMessage.value.trim()) newMessage.value = messageContent;
      if (!pendingAttachments.value.length) {
        pendingAttachments.value = attachments.map((attachment) => ({
          key: attachment.id,
          name: attachment.name,
          attachment,
        }));
      }
      useToast().show({
        type: "error",
        title: t("conversations.translation.sendFailedTitle"),
        message: t("conversations.translation.sendFailedMessage"),
        duration: 10000,
        action: {
          label: t("conversations.translation.sendUntranslated"),
          onClick: () => void sendMessage({ translate: false }),
        },
      });
      return;
    }

    // Mark optimistic message as failed
    if (messagesList) {
      const messageIndex = messagesList.findIndex((m) => m.id === tempId);
      if (messageIndex !== -1) {
        messagesList[messageIndex] = {
          ...messagesList[messageIndex],
          deliveryState: "failed",
          errorMessage: getErrorMessage(error, "Failed to send message"),
        };
      }
    }

    // Clear typing state on error
    if (isPlaygroundMode.value) {
      isAgentTyping.value = false;
    }
  } finally {
    isSendingMessage.value = false;
  }
};

const retryMessage = async (messageId: string) => {
  // Find the failed message
  const messagesList = isPlaygroundMode.value ? messages.value : conversation.value?.messages;
  if (!messagesList) return;

  const messageIndex = messagesList.findIndex((m) => m.id === messageId);
  if (messageIndex === -1) return;

  const failedMessage = messagesList[messageIndex];
  const messageContent = failedMessage.content;

  // Remove the failed message
  messagesList.splice(messageIndex, 1);

  // Resend by setting the newMessage (and its files, still unsent uploads) and calling sendMessage
  newMessage.value = messageContent;
  pendingAttachments.value = (failedMessage.attachments ?? []).map((attachment) => ({
    key: attachment.id,
    name: attachment.name,
    attachment,
  }));
  await sendMessage();
};

const exportConversation = async (format: "pdf" | "csv") => {
  if (!conversation.value?.id) return;

  isExporting.value = true;
  try {
    const result = await HayApi.conversations.export.query({
      conversationId: conversation.value.id,
      format,
    });

    const binaryString = atob(result.base64Data);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: result.mimeType });

    const url = window.URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = result.fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(url);
    // The export carries the reader's translation; the original text is always there.
    if (result.translationIncomplete) {
      const { useToast } = await import("@/composables/useToast");
      useToast().warning(t("conversations.detail.exportTranslationIncomplete"));
    }
  } catch (error) {
    console.error("Failed to export conversation:", error);
    const { useToast } = await import("@/composables/useToast");
    const toast = useToast();
    toast.error(t("common.error"), t("conversations.detail.exportFailed"));
  } finally {
    isExporting.value = false;
  }
};

/** D2-5: the order-centric evidence pack, starting from this conversation. */
const openEvidencePack = () => {
  if (!conversation.value?.id) return;
  useRouter().push({ path: "/evidence", query: { conversation: conversation.value.id } });
};

const viewConversation = (id: string) => {
  navigateTo(`/conversations/${id}`);
};

const scrollToMessage = (messageId: string) => {
  // eslint-disable-next-line no-undef
  nextTick(() => {
    document.getElementById(`message-${messageId}`)?.scrollIntoView({ block: "center" });
  });
};

const scrollToBottom = () => {
  // eslint-disable-next-line no-undef
  nextTick(() => {
    if (messagesContainer.value) {
      messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight;
    }
  });
};

// Track previous message count to detect new messages
const previousMessageCount = ref(0);

// Fetch conversation data
const fetchConversation = async () => {
  // Skip if in playground mode and no conversation ID yet
  if (isPlaygroundMode.value && !conversationId.value) return;

  try {
    // Only show loading skeleton on initial load
    if (!conversation.value) {
      loading.value = true;
    }
    const result = await HayApi.conversations.get.query({ id: conversationId.value });

    // Check if new messages were received
    const currentMessageCount = result.messages?.length || 0;
    if (previousMessageCount.value > 0 && currentMessageCount > previousMessageCount.value) {
      // Get the new messages
      const newMessagesCount = currentMessageCount - previousMessageCount.value;
      const newMessages = result.messages?.slice(-newMessagesCount) || [];

      // Check if any new message is from user (customer)
      const hasNewUserMessage = newMessages.some((msg) => msg.type === MessageType.CUSTOMER);

      if (hasNewUserMessage) {
        playSound("/sounds/message-received.mp3");
      }
    }
    previousMessageCount.value = currentMessageCount;

    conversation.value = result;

    // Populate the customer's other conversations (skip in playground mode,
    // which has no real customer).
    if (result.customer?.id && !isPlaygroundMode.value) {
      void fetchPreviousConversations(result.customer.id);
    }

    // Populate related articles from conversation's linked documents
    const documentIds = result.document_ids;
    if (documentIds && documentIds.length > 0) {
      try {
        const docs = await Promise.all(
          documentIds.map((id) => HayApi.documents.getById.query({ id })),
        );
        relatedDocuments.value = docs.map((doc) => ({
          id: doc.id,
          title: doc.title,
          url: doc.sourceUrl || "",
          snippet: doc.description || "",
          category: doc.categories?.[0],
        }));
      } catch (err) {
        console.error("Failed to fetch related documents:", err);
        relatedDocuments.value = [];
      }
    } else {
      relatedDocuments.value = [];
    }

    // Playground mode: Transform messages for display
    if (isPlaygroundMode.value) {
      const allMessages = result.messages || [];

      // Transform messages to match the component format
      const transformedMessages: DisplayMessage[] = allMessages.map((msg) => {
        let sender = "system";
        if (msg.sender) {
          sender =
            msg.sender === "assistant" ? "agent" : msg.sender === "user" ? "customer" : msg.sender;
        }

        return {
          id: msg.id,
          content: msg.content,
          timestamp: msg.created_at,
          created_at: msg.created_at,
          type: msg.type,
          sender,
          metadata: msg.metadata,
          attachments: msg.attachments,
          status: msg.status,
          providerStatus: msg.providerStatus,
          providerError: msg.providerError,
        };
      });

      // Check if we have new messages
      if (transformedMessages.length > messages.value.length) {
        messages.value = transformedMessages;
        isAgentTyping.value = false;
        scrollToBottom();
      }

      // Update orchestrator status
      lastOrchestratorCheck.value = new Date().toLocaleTimeString();
      orchestratorStatus.value = result.status;
    } else {
      // Fetch assigned user info if conversation is taken over
      if (result.status === "human-took-over") {
        assignedUser.value = await HayApi.conversations.getAssignedUser.query({
          conversationId: conversationId.value,
        });
        humanTakeover.value = assignedUser.value?.id === currentUserId.value;
      } else {
        assignedUser.value = null;
        humanTakeover.value = false;
      }
    }
  } catch (error) {
    console.error("Failed to fetch conversation:", error);
    // Show error toast or redirect
  } finally {
    loading.value = false;
  }
};

// Helper function to play sounds
const playSound = (soundPath: string) => {
  try {
    const audio = new Audio(soundPath);
    audio.volume = 0.5;
    audio.play().catch((error) => {
      console.error("Failed to play sound:", error);
    });
  } catch (error) {
    console.error("Error creating audio:", error);
  }
};

// WebSocket setup
const { useWebSocket } = await import("@/composables/useWebSocket");
const websocket = useWebSocket();
let unsubscribeMessage: (() => void) | null = null;
let unsubscribeStatusChanged: (() => void) | null = null;
let unsubscribeConversationUpdated: (() => void) | null = null;
let unsubscribeMessageApproved: (() => void) | null = null;
let unsubscribeMessageBlocked: (() => void) | null = null;
let unsubscribeMessageStatus: (() => void) | null = null;
let unsubscribeMessageMedia: (() => void) | null = null;

// Lifecycle
onMounted(async () => {
  // Playground mode: Create test conversation first
  if (isPlaygroundMode.value) {
    await createTestConversation();
  } else {
    // Regular mode: Fetch conversation
    await Promise.all([fetchConversation()]);
    if (highlightedMessageId.value) scrollToMessage(highlightedMessageId.value);
  }

  // Setup WebSocket connection for real-time updates
  websocket.connect();

  // Subscribe to this specific conversation to receive its messages
  logger.debug("[WebSocket] Subscribing to conversation:", conversationId.value);
  websocket.send({
    type: "subscribe",
    conversationId: conversationId.value,
  });

  // Listen for new messages (full message data)
  unsubscribeMessage = websocket.on("message", async (payload: unknown) => {
    logger.debug("[WebSocket] Received message event with full data", payload);
    if (isMessageEventPayload(payload) && payload.data) {
      const messageData = payload.data;

      // Dashboard clients receive messages for EVERY conversation in the org
      // (for sidebar/visibility). In regular mode, ignore any message that does
      // not belong to the conversation currently open, otherwise it leaks into
      // the wrong thread. Playground mode has no persisted conversation id.
      if (
        !isPlaygroundMode.value &&
        payload.conversationId &&
        payload.conversationId !== conversationId.value
      ) {
        return;
      }

      // Check if this message belongs to the current conversation
      // In playground mode, check messages array, in regular mode check conversation
      if (isPlaygroundMode.value) {
        // First, try to find and replace optimistic message (pending message with matching content)
        const optimisticIndex = messages.value.findIndex(
          (m) =>
            m.deliveryState === "pending" &&
            m.content === messageData.content &&
            m.type === messageData.type,
        );

        if (optimisticIndex !== -1) {
          // Replace optimistic message with real one
          logger.debug(
            "[WebSocket] Replacing optimistic message with real message:",
            messageData.id,
          );
          messages.value[optimisticIndex] = {
            id: messageData.id,
            content: messageData.content,
            type: messageData.type,
            sender: messageData.type === MessageType.CUSTOMER ? "customer" : "agent",
            timestamp: messageData.timestamp,
            created_at: messageData.timestamp,
            metadata: messageData.metadata,
            status: messageData.status,
            deliveryState: "sent",
          };
          return;
        }

        // Check if message already exists - if so, update it (for tool call responses)
        const existingMessageIndex = messages.value.findIndex((m) => m.id === messageData.id);
        if (existingMessageIndex !== -1) {
          logger.debug("[WebSocket] Updating existing message:", messageData.id);
          messages.value[existingMessageIndex] = {
            id: messageData.id,
            content: messageData.content,
            type: messageData.type,
            sender: messageData.type === MessageType.CUSTOMER ? "customer" : "agent",
            timestamp: messageData.timestamp,
            created_at: messageData.timestamp,
            metadata: messageData.metadata,
            status: messageData.status,
            deliveryState: "sent",
          };
          return;
        }

        // Add new message to playground messages
        messages.value.push({
          id: messageData.id,
          content: messageData.content,
          type: messageData.type,
          sender: messageData.type === MessageType.CUSTOMER ? "customer" : "agent",
          timestamp: messageData.timestamp,
          created_at: messageData.timestamp,
          metadata: messageData.metadata,
          status: messageData.status,
          deliveryState: "sent",
        });

        // Clear typing indicator when bot message is received
        if (messageData.type === MessageType.BOT_AGENT) {
          isAgentTyping.value = false;
        }

        scrollToBottom();
      } else if (conversation.value && conversation.value.messages) {
        // First, try to find and replace optimistic message (pending message with matching content)
        // A translated reply's saved content differs from what was typed, which
        // is kept in its translations.
        const sentVersions = [
          messageData.content,
          ...Object.values(messageData.translations ?? {}),
        ];
        const optimisticIndex = conversation.value.messages.findIndex(
          (m) =>
            m.deliveryState === "pending" &&
            sentVersions.includes(m.content) &&
            m.type === messageData.type,
        );

        if (optimisticIndex !== -1) {
          // Replace optimistic message with real one
          logger.debug(
            "[WebSocket] Replacing optimistic message with real message:",
            messageData.id,
          );
          conversation.value.messages[optimisticIndex] = {
            id: messageData.id,
            content: messageData.content,
            type: messageData.type,
            created_at: messageData.timestamp,
            conversation_id: conversationId.value,
            updated_at: messageData.timestamp,
            status: messageData.status || "approved",
            metadata: messageData.metadata,
            attachments:
              messageData.attachments ?? conversation.value.messages[optimisticIndex].attachments,
            translations: messageData.translations ?? null,
            detectedLanguage: messageData.detectedLanguage ?? null,
            deliveryState: "sent",
          };
          return;
        }

        // Check if message already exists - if so, update it (for tool call responses)
        const existingMessageIndex = conversation.value.messages.findIndex(
          (m) => m.id === messageData.id,
        );
        if (existingMessageIndex !== -1) {
          logger.debug("[WebSocket] Updating existing message:", messageData.id);
          const existing = conversation.value.messages[existingMessageIndex];
          // Keep cached translations unless the content changed.
          const sameContent = existing?.content === messageData.content;
          conversation.value.messages[existingMessageIndex] = {
            id: messageData.id,
            content: messageData.content,
            type: messageData.type,
            created_at: messageData.timestamp,
            conversation_id: conversationId.value,
            updated_at: messageData.timestamp,
            status: messageData.status || "approved",
            metadata: messageData.metadata,
            attachments:
              messageData.attachments ??
              conversation.value.messages[existingMessageIndex].attachments,
            translations:
              messageData.translations ?? (sameContent ? existing?.translations : null) ?? null,
            detectedLanguage:
              messageData.detectedLanguage ??
              (sameContent ? existing?.detectedLanguage : null) ??
              null,
            deliveryState: "sent",
          };
          return;
        }

        // Add new message to regular conversation
        conversation.value.messages.push({
          id: messageData.id,
          content: messageData.content,
          type: messageData.type,
          created_at: messageData.timestamp,
          conversation_id: conversationId.value,
          updated_at: messageData.timestamp,
          status: messageData.status || "approved",
          metadata: messageData.metadata,
          attachments: messageData.attachments,
          translations: messageData.translations ?? null,
          detectedLanguage: messageData.detectedLanguage ?? null,
          deliveryState: "sent",
        });

        // Clear typing indicator when bot message is received
        if (messageData.type === MessageType.BOT_AGENT) {
          isTyping.value = false;
        }

        scrollToBottom();

        // Play sound for customer messages
        if (messageData.type === MessageType.CUSTOMER) {
          playSound("/sounds/message-received.mp3");
        }
      }
    }
  });

  // Debounce timer for conversation refreshes to prevent excessive API calls
  let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  const debouncedRefreshConversation = async (reason: string) => {
    logger.debug(`[WebSocket] Conversation refresh requested (${reason}), debouncing...`);

    // Clear any pending refresh
    if (refreshDebounceTimer) {
      clearTimeout(refreshDebounceTimer);
    }

    // Schedule new refresh after 300ms
    refreshDebounceTimer = setTimeout(async () => {
      logger.debug(`[WebSocket] Executing debounced refresh (${reason})`);
      await fetchConversation();
      refreshDebounceTimer = null;
    }, 300);
  };

  // The channel plugin moved the reply window (a new customer message).
  unsubscribeConversationUpdated = websocket.on("conversation_updated", (payload: unknown) => {
    if (!isReplyWindowPayload(payload) || payload.id !== conversationId.value) return;
    if (conversation.value && payload.reply_window_expires_at !== undefined) {
      conversation.value.reply_window_expires_at = payload.reply_window_expires_at;
    }
    // A product case completed or was emailed (D8-14/15).
    if (conversation.value && payload.metadata && "productCase" in payload.metadata) {
      conversation.value.metadata = {
        ...(conversation.value.metadata ?? {}),
        productCase: payload.metadata.productCase,
      };
    }
  });

  // Listen for status changes
  unsubscribeStatusChanged = websocket.on(
    "conversation_status_changed",
    async (payload: unknown) => {
      if (!isConversationEventPayload(payload)) return;
      if (payload.conversationId === conversationId.value) {
        logger.debug("[WebSocket] Conversation status changed", payload);

        // Handle processing phase for typing indicator
        if (payload.processingPhase) {
          const isProcessing = payload.processingPhase !== "idle";

          if (isPlaygroundMode.value) {
            isAgentTyping.value = isProcessing;
          } else {
            isTyping.value = isProcessing;
          }
        }

        await debouncedRefreshConversation("status_changed");
      }
    },
  );

  // Listen for message approval events
  unsubscribeMessageApproved = websocket.on("message_approved", async (payload: unknown) => {
    logger.debug("[WebSocket] Received message_approved event", payload);
    if (isConversationEventPayload(payload) && payload.conversationId === conversationId.value) {
      logger.debug("[WebSocket] Message approved in current conversation");
      await debouncedRefreshConversation("message_approved");
      // Scroll will happen after refresh completes
      setTimeout(() => scrollToBottom(), 350);
    }
  });

  // Listen for message block events
  unsubscribeMessageBlocked = websocket.on("message_blocked", async (payload: unknown) => {
    logger.debug("[WebSocket] Received message_blocked event", payload);
    if (isConversationEventPayload(payload) && payload.conversationId === conversationId.value) {
      logger.debug("[WebSocket] Message blocked in current conversation");
      await debouncedRefreshConversation("message_blocked");
    }
  });

  // Provider delivery status (sent/delivered/read/failed) — patch the message in place
  unsubscribeMessageStatus = websocket.on("message_status_updated", (payload: unknown) => {
    if (!isMessageStatusEventPayload(payload)) return;
    if (payload.conversationId !== conversationId.value || !payload.messageId) return;
    const target = conversation.value?.messages?.find((m) => m.id === payload.messageId);
    if (!target) return;
    target.providerStatus = payload.providerStatus ?? null;
    target.providerError = payload.providerError ?? null;
  });

  // The AI read a file (or a scan finished): patch the message's files in place.
  unsubscribeMessageMedia = websocket.on("message_media_updated", (payload: unknown) => {
    if (!isMessageMediaEventPayload(payload)) return;
    if (payload.conversationId !== conversationId.value || !payload.messageId) return;
    const target = conversation.value?.messages?.find((m) => m.id === payload.messageId);
    if (!target || !Array.isArray(payload.attachments)) return;
    target.attachments = payload.attachments;
  });
});

// eslint-disable-next-line no-undef
onUnmounted(() => {
  // Cleanup WebSocket event handlers
  if (unsubscribeMessage) unsubscribeMessage();
  if (unsubscribeStatusChanged) unsubscribeStatusChanged();
  if (unsubscribeConversationUpdated) unsubscribeConversationUpdated();
  if (unsubscribeMessageApproved) unsubscribeMessageApproved();
  if (unsubscribeMessageBlocked) unsubscribeMessageBlocked();
  if (unsubscribeMessageStatus) unsubscribeMessageStatus();
  if (unsubscribeMessageMedia) unsubscribeMessageMedia();

  // Close test conversation in playground mode
  if (isPlaygroundMode.value && conversation.value) {
    HayApi.conversations.update
      .mutate({
        id: conversation.value.id,
        data: { status: "closed" },
      })
      .catch(console.error);
  }
});

// Set page meta
definePageMeta({
  layout: "default",
  // middleware: 'auth',
});

// Head management
useHead({
  title: computed(() => `${conversation.value?.title || "New Conversation"} - Hay.chat`),
});
</script>
