<template>
  <div class="space-y-1">
    <template v-for="item in items" :key="item.title">
      <NuxtLink
        v-if="!item.items && item.url"
        :to="item.url"
        class="flex min-h-11 items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground md:min-h-0"
        :class="{
          'bg-accent text-accent-foreground': item.isActive,
        }"
      >
        <component :is="item.icon" class="h-4 w-4" />
        <span>{{ item.title }}</span>
        <Badge v-if="item.badge" class="ms-auto">
          {{ item.badge }}
        </Badge>
      </NuxtLink>

      <div v-else>
        <button
          class="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground md:min-h-0"
          @click="toggleExpanded(item.title)"
        >
          <component :is="item.icon" class="h-4 w-4" />
          <span>{{ item.title }}</span>
          <ChevronRight
            class="rtl:-scale-x-100 ms-auto h-4 w-4 transition-transform"
            :class="{ 'rotate-90': expanded[item.title] }"
          />
        </button>
        <div v-if="expanded[item.title]" class="ms-7 space-y-1">
          <NuxtLink
            v-for="subItem in item.items"
            :key="subItem.title"
            :to="subItem.url"
            class="flex min-h-11 items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm text-neutral-muted transition-colors hover:bg-accent hover:text-accent-foreground md:min-h-0"
            :class="{
              'bg-accent text-accent-foreground': subItem.isActive,
            }"
          >
            <span class="min-w-0 truncate">{{ subItem.title }}</span>
            <PluginStatusDot v-if="subItem.needsSetup" status="needs_setup" side="right" />
          </NuxtLink>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { reactive, watchEffect, type Component } from "vue";
import { ChevronRight } from "lucide-vue-next";
import PluginStatusDot from "@/components/plugins/PluginStatusDot.vue";

interface NavItem {
  title: string;
  url?: string;
  icon?: Component;
  badge?: string;
  isActive?: boolean;
  items?: {
    title: string;
    url: string;
    isActive?: boolean;
    /** An enabled plugin that still needs setup: shows an amber dot. */
    needsSetup?: boolean;
  }[];
}

interface Props {
  items: NavItem[];
}

const props = defineProps<Props>();

const expanded = reactive<Record<string, boolean>>({});

// Auto-expand sections with active subitems
watchEffect(() => {
  props.items.forEach((item) => {
    if (item.items) {
      const hasActiveSubitem = item.items.some((subItem) => subItem.isActive);
      if (hasActiveSubitem) {
        expanded[item.title] = true;
      }
    }
  });
});

const toggleExpanded = (title: string) => {
  expanded[title] = !expanded[title];
};
</script>
