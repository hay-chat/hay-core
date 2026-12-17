<template>
  <!--
    Portalled, so a scrolling table or card cannot cut the menu off. No closing animation: it keeps
    the menu mounted, holding focus, while a dialog opened by an item tries to take it.
  -->
  <DropdownMenuPortal>
    <RekaDropdownMenuContent
      v-bind="$attrs"
      :side="side"
      :align="align"
      :side-offset="8"
      :collision-padding="8"
      :class="
        cn(
          'z-50 flex max-h-[--reka-dropdown-menu-content-available-height] min-w-[8rem] flex-col overflow-y-auto rounded-md border bg-background p-1 shadow-md data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95',
          props.class,
        )
      "
      @close-auto-focus="keepMovedFocus"
    >
      <slot />
    </RekaDropdownMenuContent>
  </DropdownMenuPortal>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from "vue";
import { DropdownMenuPortal, DropdownMenuContent as RekaDropdownMenuContent } from "reka-ui";
import { cn } from "@/lib/utils";

defineOptions({ inheritAttrs: false });

const props = withDefaults(
  defineProps<{
    align?: "start" | "end";
    side?: "top" | "bottom";
    class?: HTMLAttributes["class"];
  }>(),
  { align: "start", side: "bottom", class: undefined },
);

/** Closing returns focus to the trigger, unless the chosen item already moved it (to a dialog). */
function keepMovedFocus(event: Event) {
  if (document.activeElement?.closest('[role="dialog"]')) event.preventDefault();
}
</script>
