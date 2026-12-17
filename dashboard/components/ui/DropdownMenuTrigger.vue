<template>
  <RekaDropdownMenuTrigger :as-child="asChild">
    <slot />
  </RekaDropdownMenuTrigger>
</template>

<script setup lang="ts">
import { DropdownMenuTrigger as RekaDropdownMenuTrigger } from "reka-ui";

defineProps<{
  asChild?: boolean;
}>();
</script>
