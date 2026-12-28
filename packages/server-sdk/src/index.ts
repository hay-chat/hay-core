/**
 * @hay-chat/server-sdk — Server-side SDK for attaching context and secrets to Hay conversations.
 *
 * Usage:
 *   import { Hay } from "@hay-chat/server-sdk";
 *   const hay = new Hay({ apiKey: "hay_sk_...", organizationId: "...", baseUrl: "https://hay.example.com" });
 *   await hay.conversations.addSecrets(conversationId, { auth: "user-token" });
 *   await hay.conversations.addContext(conversationId, { plan: "pro" });
 *   await hay.customers.addContext("ext_user_123", { name: "Alice", plan: "enterprise" });
 *
 *   import { signCustomerIdentity } from "@hay-chat/server-sdk";
 *   const identity = signCustomerIdentity(process.env.HAY_IDENTITY_SECRET, user.id);
 */

import { createHmac } from "node:crypto";

export interface HayConfig {
  apiKey: string;
  organizationId: string;
  /** Your Hay server URL: the `baseUrl` in the snippet under Channels > Webchat > Install. */
  baseUrl: string;
}

const REQUEST_TIMEOUT_MS = 30_000;

/** The API key travels with every call, so the server must be https (plain http only on this machine). */
function assertSecureBaseUrl(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("[Hay SDK] baseUrl is not a valid URL");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("[Hay SDK] baseUrl must use https");
  }
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

async function callEndpoint(
  baseUrl: string,
  apiKey: string,
  organizationId: string,
  path: string,
  body: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${baseUrl}/v1/${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "X-Organization-Id": organizationId,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "(no body)");
    throw new Error(`[Hay SDK] ${path} failed (${res.status}): ${text}`);
  }
}

export class Hay {
  private baseUrl: string;
  private apiKey: string;
  private organizationId: string;

  constructor({ apiKey, organizationId, baseUrl }: HayConfig) {
    if (!apiKey || !organizationId || !baseUrl) {
      throw new Error("[Hay SDK] apiKey, organizationId and baseUrl are required");
    }
    assertSecureBaseUrl(baseUrl);
    this.apiKey = apiKey;
    this.organizationId = organizationId;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  conversations = {
    /**
     * Attach secrets to a conversation. Secrets are stored ephemerally in Redis
     * and are never sent to the LLM — they are injected into MCP tool calls only.
     */
    addSecrets: (conversationId: string, secrets: Record<string, string>): Promise<void> => {
      return callEndpoint(
        this.baseUrl,
        this.apiKey,
        this.organizationId,
        "conversations.addSecrets",
        {
          id: conversationId,
          secrets,
        },
      );
    },

    /**
     * Merge public context into a conversation. Context is stored in the database
     * and injected into the AI prompt on every turn.
     */
    addContext: (conversationId: string, context: Record<string, JsonValue>): Promise<void> => {
      return callEndpoint(
        this.baseUrl,
        this.apiKey,
        this.organizationId,
        "conversations.addContext",
        {
          id: conversationId,
          context,
        },
      );
    },
  };

  customers = {
    /**
     * Merge persistent public context into a customer by their external ID.
     * Context is loaded automatically on every new conversation for that customer.
     */
    addContext: (externalId: string, context: Record<string, JsonValue>): Promise<void> => {
      return callEndpoint(this.baseUrl, this.apiKey, this.organizationId, "customers.addContext", {
        externalId,
        context,
      });
    },
  };
}

/** The three widget config fields that say who the signed-in customer is. */
export interface CustomerIdentity {
  customerExternalId: string;
  /** Unix seconds. The widget treats the visitor as anonymous after this. */
  customerExternalIdExpiresAt: number;
  customerExternalIdSignature: string;
}

export interface SignCustomerIdentityOptions {
  /** How long the signature works, in seconds. Default 1 hour, at most 24 hours. */
  expiresInSeconds?: number;
}

export const DEFAULT_IDENTITY_LIFETIME_SECONDS = 60 * 60;
export const MAX_IDENTITY_LIFETIME_SECONDS = 24 * 60 * 60;

/**
 * Sign a customer id for the webchat widget, on your server. Spread the result
 * into the widget config for a signed-in customer. The signature expires, so
 * compute it on every page load (or when the widget asks for a fresh one).
 *
 * `identitySecret` is under Channels > Webchat > Install in the dashboard.
 * Never send it to the browser or put it in an app.
 */
export function signCustomerIdentity(
  identitySecret: string,
  customerExternalId: string,
  { expiresInSeconds = DEFAULT_IDENTITY_LIFETIME_SECONDS }: SignCustomerIdentityOptions = {},
): CustomerIdentity {
  if (!identitySecret || !customerExternalId) {
    throw new Error("[Hay SDK] identitySecret and customerExternalId are required");
  }
  if (
    !Number.isInteger(expiresInSeconds) ||
    expiresInSeconds <= 0 ||
    expiresInSeconds > MAX_IDENTITY_LIFETIME_SECONDS
  ) {
    throw new Error(
      `[Hay SDK] expiresInSeconds must be a whole number from 1 to ${MAX_IDENTITY_LIFETIME_SECONDS}`,
    );
  }
  const customerExternalIdExpiresAt = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return {
    customerExternalId,
    customerExternalIdExpiresAt,
    customerExternalIdSignature: customerIdentitySignature(
      identitySecret,
      customerExternalId,
      customerExternalIdExpiresAt,
    ),
  };
}

/**
 * The signature for a given expiry (Unix seconds), for servers that set the
 * expiry themselves. Most callers want {@link signCustomerIdentity}.
 *
 *   key       = HMAC-SHA256(key: "hay-webchat-identity-v2", message: identitySecret)
 *   signature = hex(HMAC-SHA256(key, `${expiresAt}\n${customerExternalId}`))
 */
export function customerIdentitySignature(
  identitySecret: string,
  customerExternalId: string,
  expiresAt: number,
): string {
  const key = createHmac("sha256", "hay-webchat-identity-v2")
    .update(identitySecret, "utf8")
    .digest();
  return createHmac("sha256", key)
    .update(`${expiresAt}\n${customerExternalId}`, "utf8")
    .digest("hex");
}
