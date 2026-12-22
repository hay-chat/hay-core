/**
 * Hay Plugin SDK - Storefront Types
 *
 * A plugin that connects a store tells core which addresses the store is
 * served from. The chat widget is then allowed on those addresses while the
 * plugin is enabled, without the merchant listing them as allowed domains.
 *
 * @module @hay/plugin-sdk/types/storefront
 */

export interface HayStorefrontRuntimeAPI {
  /**
   * Replace the store's addresses. Exact hostnames only ("shop.example.com"):
   * no scheme, port, path or wildcard, at most 20. An empty list clears them.
   */
  setDomains(domains: string[]): Promise<void>;
}
