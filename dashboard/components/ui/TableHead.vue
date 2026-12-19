<template>
  <th class="table-h">
    <slot />
  </th>
</template>

<style lang="scss">
.table-h {
  @apply h-12 px-4 text-start align-middle font-medium text-neutral-muted [&:has([role=checkbox])]:pe-0 border-b;
}
</style>
