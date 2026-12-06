<template>
  <!-- How long a silent conversation stays open on each channel, up to three days. -->
  <Card>
    <CardHeader>
      <CardTitle>{{ $t("conversationClose.title") }}</CardTitle>
      <CardDescription>{{ $t("conversationClose.description") }}</CardDescription>
    </CardHeader>
    <CardContent v-if="loaded" class="space-y-6">
      <div class="space-y-3">
        <div
          v-for="ch in channels"
          :key="ch.channel"
          class="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
        >
          <span class="text-sm font-medium">{{ ch.name }}</span>
          <Input
            :model-value="closeMinutes[ch.channel] ? String(closeMinutes[ch.channel]) : DEFAULT"
            type="select"
            :aria-label="`${ch.name}: ${$t('conversationClose.closeAfter')}`"
            :options="optionsFor(ch.channel)"
            @update:model-value="setCloseMinutes(ch.channel, String($event))"
          />
        </div>
      </div>

      <Button :loading="isSaving" @click="save">
        {{ $t("conversationClose.save") }}
      </Button>
    </CardContent>
  </Card>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { Hay } from "@/utils/api";
import { useAppStore } from "@/stores/app";
import { useToast } from "@/composables/useToast";

const DEFAULT = "default";
// Choices offered, in minutes; the server caps them at three days.
const PRESETS = [15, 30, 60, 120, 240, 480, 720, 1440, 2880, 4320];

const { t } = useI18n();
const toast = useToast();
const appStore = useAppStore();

const loaded = ref(false);
const isSaving = ref(false);
// Channel id -> minutes; a missing channel uses its default.
const closeMinutes = ref<Record<string, number>>({});
const defaults = ref<Record<string, number>>({});
const maxMinutes = ref(4320);

// Web Chat plus every enabled channel plugin, keyed by channel id (never plugin id).
const channels = computed(() => [
  { channel: "web", name: t("conversationClose.webChat") },
  ...appStore.plugins
    .filter((p) => p.enabled && p.type?.includes("channel") && p.channel)
    .map((p) => ({ channel: p.channel as string, name: p.name })),
]);

function formatDuration(minutes: number): string {
  if (minutes % 1440 === 0) return t("conversationClose.days", minutes / 1440);
  if (minutes % 60 === 0) return t("conversationClose.hours", minutes / 60);
  return t("conversationClose.minutes", minutes);
}

function optionsFor(channel: string) {
  const channelDefault = defaults.value[channel];
  const saved = closeMinutes.value[channel];
  const minutes = [...new Set([...PRESETS, ...(saved ? [saved] : [])])]
    .filter((m) => m <= maxMinutes.value)
    .sort((a, b) => a - b);
  return [
    {
      label: channelDefault
        ? t("conversationClose.defaultWith", { duration: formatDuration(channelDefault) })
        : t("conversationClose.default"),
      value: DEFAULT,
    },
    ...minutes.map((m) => ({ label: formatDuration(m), value: String(m) })),
  ];
}

function setCloseMinutes(channel: string, value: string) {
  const next = { ...closeMinutes.value };
  if (value === DEFAULT) delete next[channel];
  else next[channel] = Number(value);
  closeMinutes.value = next;
}

async function load() {
  try {
    const result = await Hay.organizations.getConversationCloseTimes.query();
    closeMinutes.value = { ...result.closeMinutes };
    defaults.value = result.defaults;
    maxMinutes.value = result.maxMinutes;
    loaded.value = true;
  } catch (error) {
    console.error("Failed to load conversation close times:", error);
    toast.error(t("conversationClose.loadFailed"));
  }
}

async function save() {
  isSaving.value = true;
  try {
    await Hay.organizations.updateConversationCloseTimes.mutate({
      closeMinutes: closeMinutes.value,
    });
    toast.success(t("conversationClose.saveSuccess"));
  } catch (error) {
    console.error("Failed to save conversation close times:", error);
    toast.error(t("conversationClose.saveFailed"));
  } finally {
    isSaving.value = false;
  }
}

onMounted(async () => {
  await Promise.all([load(), appStore.plugins.length ? undefined : appStore.fetchPlugins()]);
});
</script>
