<template>
  <RekaDropdownMenuItem
    :class="
      cn(
        'relative flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none transition-colors whitespace-nowrap data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none',
        props.class,
      )
    "
    @select="$emit('click')"
  >
    <slot />
  </RekaDropdownMenuItem>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { DropdownMenuItem as RekaDropdownMenuItem } from "reka-ui";
import { cn } from "@/lib/utils";

const props = defineProps<{ class?: HTMLAttributes["class"] }>();

defineEmits<{
  click: [];
}>();
</script>
