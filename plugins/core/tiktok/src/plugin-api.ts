import type { HayLogger } from "@hay/plugin-sdk/types";

/**
 * HTTP client for the main server's plugin-api tRPC endpoints.
 *
 * The worker receives HAY_API_URL and HAY_API_TOKEN from the plugin runner;
 * they authenticate requests back to the main server.
 */
export class PluginApiClient {
  private readonly apiUrl: string;
  private readonly apiToken: string;

  constructor(logger: HayLogger) {
    this.apiUrl = process.env.HAY_API_URL || "";
    this.apiToken = process.env.HAY_API_TOKEN || "";

    if (!this.apiUrl) logger.warn("HAY_API_URL not set — plugin API calls will fail");
    if (!this.apiToken) logger.warn("HAY_API_TOKEN not set — plugin API calls will fail");
  }

  /**
   * Call a tRPC mutation. tRPC without a data transformer takes the raw input
   * as the POST body and answers `{ result: { data } }`.
   */
  async mutation<T>(procedure: string, input: Record<string, unknown>): Promise<T> {
    const response = await fetch(`${this.apiUrl}/v1/pluginApi.${procedure}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiToken}`,
      },
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      throw new Error(`Plugin API call failed: ${response.status} ${await response.text()}`);
    }

    const payload = (await response.json()) as { result?: { data?: T } };
    return (payload.result?.data ?? payload) as T;
  }
}
