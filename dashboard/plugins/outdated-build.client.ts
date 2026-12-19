import type { NuxtApp } from "nuxt/app";

export const CHECK_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Tell Nuxt when a newer build is live, so an open tab loads it on its next
 * navigation. Replaces Nuxt's own check (checkOutdatedBuildInterval, off in
 * nuxt.config), which throws an unhandled rejection and never checks again
 * after one failed request, e.g. a laptop waking up offline.
 */
export default defineNuxtPlugin((nuxtApp: NuxtApp) => {
  if (import.meta.dev) return;

  const { baseURL, buildAssetsDir, buildId, cdnURL } = useRuntimeConfig().app;
  const assetsPath = buildAssetsDir.replace(/^\/+|\/+$/g, "");
  const latestUrl = `${(cdnURL || baseURL).replace(/\/+$/, "")}/${assetsPath}/builds/latest.json`;

  const timer = setInterval(async () => {
    try {
      const response = await fetch(`${latestUrl}?${Date.now()}`);
      if (!response.ok) return;
      const latest = await response.json();
      if (!latest.id || latest.id === buildId) return;
      clearInterval(timer);
      await nuxtApp.hooks.callHook("app:manifest:update", latest);
    } catch {
      // Offline or mid-deploy: the next interval tries again.
    }
  }, CHECK_INTERVAL_MS);
});
