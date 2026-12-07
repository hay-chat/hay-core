import type { HayLogger } from "@hay/plugin-sdk/types";

/**
 * Longest a call to core may take. Twilio gives the webhook 15 s; answering
 * before that keeps the request from hanging. A message core stored anyway is
 * deduped by its MessageSid if Twilio redelivers it.
 */
export const CORE_CALL_TIMEOUT_MS = 12_000;

/**
 * Calls core's plugin API (tRPC over HTTP). The runner gives the worker
 * HAY_API_URL and a scoped HAY_API_TOKEN.
 */
export class PluginApiClient {
  private readonly apiUrl: string;
  private readonly apiToken: string;

  constructor(private readonly logger: HayLogger) {
    this.apiUrl = process.env.HAY_API_URL || "";
    this.apiToken = process.env.HAY_API_TOKEN || "";
    if (!this.apiUrl) this.logger.warn("HAY_API_URL not set — plugin API calls will fail");
    if (!this.apiToken) this.logger.warn("HAY_API_TOKEN not set — plugin API calls will fail");
  }

  /** tRPC mutation; the raw input is the POST body, the output is `result.data`. */
  async mutation<T>(procedure: string, input: Record<string, unknown>): Promise<T> {
    const response = await fetch(`${this.apiUrl}/v1/pluginApi.${procedure}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiToken}`,
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(CORE_CALL_TIMEOUT_MS),
    });

    if (!response.ok) {
      // Status only: core's error body can echo the input (the customer's message).
      throw new Error(`Plugin API call ${procedure} failed: HTTP ${response.status}`);
    }

    const data = (await response.json()) as { result?: { data?: T } } | T;
    if (data && typeof data === "object" && "result" in data && data.result?.data !== undefined) {
      return data.result.data;
    }
    return data as T;
  }
}

/** What the webhook needs from core: `messages.receive`. */
export interface MessageReceiver {
  receive(input: Record<string, unknown>): Promise<{ deduped?: boolean }>;
}

export function messageReceiver(logger: HayLogger): MessageReceiver {
  return {
    receive: (input) =>
      new PluginApiClient(logger).mutation<{ deduped?: boolean }>("messages.receive", input),
  };
}
