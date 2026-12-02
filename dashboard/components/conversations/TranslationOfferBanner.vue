<template>
  <!--
    Translation is off until someone asks for it. A conversation in another language
    offers to translate it once; after that, the banner offers to always translate.
  -->
  <div class="border-b bg-sky-50 px-4 py-3" data-testid="translation-offer">
    <div
      v-if="step === 'offer'"
      class="flex flex-col gap-3 sm:flex-row sm:items-center"
      data-testid="translation-offer-conversation"
    >
      <Languages class="hidden h-5 w-5 flex-shrink-0 text-sky-700 sm:block" aria-hidden="true" />
      <p class="min-w-0 flex-1 text-sm text-sky-950">
        {{
          t("conversations.translation.offerTitle", {
            language: languageName(conversationLanguage, locale),
          })
        }}
      </p>
      <div class="flex items-center gap-2">
        <Button size="sm" data-testid="translation-offer-translate" @click="emit('translate')">
          {{
            t("conversations.translation.offerAction", {
              language: languageName(readerLanguage, locale),
            })
          }}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          data-testid="translation-offer-dismiss"
          @click="emit('dismiss')"
        >
          {{ t("conversations.translation.offerDismiss") }}
        </Button>
      </div>
    </div>

    <div v-else class="flex flex-col gap-3" data-testid="translation-offer-automatic">
      <div class="flex gap-3">
        <Languages
          class="mt-0.5 hidden h-5 w-5 flex-shrink-0 text-sky-700 sm:block"
          aria-hidden="true"
        />
        <div class="min-w-0 flex-1 space-y-1">
          <p class="text-sm font-medium text-sky-950">
            {{ t("conversations.translation.automaticTitle") }}
          </p>
          <p class="text-sm text-sky-950/80">
            {{ t("conversations.translation.automaticDescription") }}
          </p>
        </div>
      </div>
      <div class="flex flex-col gap-2 sm:flex-row sm:items-end sm:pl-8">
        <div class="w-full sm:max-w-xs">
          <LanguageSelect
            v-model="automaticLanguage"
            :label="t('conversations.translation.automaticLanguage')"
          />
        </div>
        <div class="flex items-center gap-2">
          <Button
            size="sm"
            :loading="saving"
            :disabled="!automaticLanguage"
            data-testid="translation-offer-enable"
            @click="enableAutomatic"
          >
            {{ t("conversations.translation.automaticEnable") }}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            data-testid="translation-offer-not-now"
            @click="emit('dismiss')"
          >
            {{ t("conversations.translation.automaticNotNow") }}
          </Button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { Languages } from "lucide-vue-next";
import { Hay } from "@/utils/api";
import { useToast } from "@/composables/useToast";
import { useUserStore } from "@/stores/user";
import { isLanguageCode, languageName, type LanguageCode } from "@/utils/languages";

const props = defineProps<{
  step: "offer" | "automatic";
  /** The customer's language. */
  conversationLanguage: LanguageCode;
  /** The language to translate into: the team member's interface language. */
  readerLanguage: LanguageCode;
}>();
const emit = defineEmits<{
  translate: [];
  dismiss: [];
  /** Automatic translation was saved to the profile in `language`. */
  enabled: [language: LanguageCode];
}>();

const { t, locale } = useI18n();
const toast = useToast();
const userStore = useUserStore();

const automaticLanguage = ref<string | null>(props.readerLanguage);
const saving = ref(false);

async function enableAutomatic() {
  const language = automaticLanguage.value;
  if (!isLanguageCode(language)) return;
  saving.value = true;
  try {
    await Hay.auth.updateProfile.mutate({ translationLanguage: language });
    if (userStore.user) userStore.user.translationLanguage = language;
    toast.success(t("conversations.translation.automaticSaved"));
    emit("enabled", language);
  } catch {
    toast.error(t("conversations.translation.automaticSaveFailed"));
  } finally {
    saving.value = false;
  }
}
</script>
