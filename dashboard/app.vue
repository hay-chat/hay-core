<template>
  <ConfigProvider :dir="dir">
    <AuthProvider>
      <div>
        <!-- Nuxt will automatically handle layouts and page routing -->
        <NuxtLayout>
          <NuxtPage />
        </NuxtLayout>
      </div>
    </AuthProvider>
  </ConfigProvider>
</template>

<script setup lang="ts">
import { ConfigProvider } from "reka-ui";

// `lang` and `dir` ("rtl" for Arabic) come from the active locale in nuxt.config.ts.
// ConfigProvider passes the direction to reka-ui (menus, sheets, sliders, tabs).
const { locale } = useI18n();
const localeHead = useLocaleHead();
const dir = computed(() => (localeHead.value.htmlAttrs.dir === "rtl" ? "rtl" : "ltr"));

// Global app configuration
useHead({
  htmlAttrs: computed(() => ({
    lang: locale.value,
    dir: dir.value,
  })),
  link: [
    {
      rel: "icon",
      type: "image/png",
      href: "/favicon.png",
    },
  ],
});

// Auth initialization is now handled by the AuthProvider component
</script>
