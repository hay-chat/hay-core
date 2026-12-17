<template>
  <div class="relative inline-flex text-start">
    <!-- Not modal: a menu item may open a dialog, which must not find the page locked. -->
    <DropdownMenuRoot :modal="false" @update:open="$emit('update:open', $event)">
      <slot />
    </DropdownMenuRoot>
  </div>
</template>

<script setup lang="ts">
import { DropdownMenuRoot } from "reka-ui";

defineEmits<{
  "update:open": [value: boolean];
}>();
</script>
