/**
 * Hay Plugin SDK - Storefront Runtime API
 *
 * HTTP client backing `HayStartContext.storefront`: reports the connected
 * store's addresses to core (`pluginApi.storefront.setDomains`), scoped by core
 * to the organization and plugin in the HAY_API_TOKEN JWT.
 *
 * @module @hay/plugin-sdk/sdk/storefront-runtime
 */

import type { HayStorefrontRuntimeAPI } from "../types/index.js";

export interface StorefrontRuntimeOptions {
  apiUrl: string;
  apiToken: string;
  /** Override fetch for testing. Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
}

export function createStorefrontRuntime(
  options: StorefrontRuntimeOptions,
): HayStorefrontRuntimeAPI {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as typeof fetch);
  const { apiUrl, apiToken } = options;

  return {
    async setDomains(domains: string[]): Promise<void> {
      const res = await fetchImpl(
        `${apiUrl.replace(/\/$/, "")}/v1/pluginApi.storefront.setDomains`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ domains }),
        },
      );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`storefront.setDomains HTTP ${res.status}: ${text || res.statusText}`);
      }
    },
  };
}
