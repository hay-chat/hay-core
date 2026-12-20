import { redisService } from "./redis.service";
import { decryptValue, encryptValue } from "@server/lib/auth/utils/encryption";

const KEY_PREFIX = "hay:conv:secrets:";
const VISITOR_KEY_PREFIX = "hay:conv:private-ctx:";
const TTL_SECONDS = 60 * 60 * 24; // 24 hours

function key(conversationId: string): string {
  return `${KEY_PREFIX}${conversationId}`;
}

function visitorKey(conversationId: string): string {
  return `${VISITOR_KEY_PREFIX}${conversationId}`;
}

function decode(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    // TODO: drop the plain JSON branch one day after this ships (entries live 24 hours).
    const json = raw.startsWith("{") ? raw : decryptValue(raw);
    return JSON.parse(json) as Record<string, string>;
  } catch {
    return {};
  }
}

export class ConversationSecretService {
  async setSecrets(conversationId: string, secrets: Record<string, string>): Promise<void> {
    const client = redisService.getClient();
    if (!client) throw new Error("Redis client not available");
    await client.set(key(conversationId), encryptValue(JSON.stringify(secrets)), "EX", TTL_SECONDS);
  }

  /** What the customer's server set. Never holds a value from the visitor's page. */
  async getSecrets(conversationId: string): Promise<Record<string, string>> {
    const client = redisService.getClient();
    if (!client) return {};
    return decode(await client.get(key(conversationId)));
  }

  /**
   * The values the page sent (`mergeVisitorSecrets`) under the ones the
   * customer's server set (`setSecrets`), which win on the same key. Only for
   * properties that accept a value from the page.
   */
  async getPrivateContext(conversationId: string): Promise<Record<string, string>> {
    const client = redisService.getClient();
    if (!client) return {};
    const [server, visitor] = await Promise.all([
      client.get(key(conversationId)),
      client.get(visitorKey(conversationId)),
    ]);
    return { ...decode(visitor), ...decode(server) };
  }

  /**
   * Merge values the visitor's page sent, by key, last one wins. Kept apart from
   * the server's set, so neither call can wipe or overwrite the other. Callers
   * pass sanitized values (see `rememberPrivateContext`); `maxKeys` caps the total.
   */
  async mergeVisitorSecrets(
    conversationId: string,
    incoming: Record<string, string>,
    maxKeys = Number.POSITIVE_INFINITY,
  ): Promise<void> {
    const client = redisService.getClient();
    if (!client) throw new Error("Redis client not available");
    const merged = decode(await client.get(visitorKey(conversationId)));
    for (const [name, value] of Object.entries(incoming)) {
      if (
        Object.prototype.hasOwnProperty.call(merged, name) ||
        Object.keys(merged).length < maxKeys
      )
        merged[name] = value;
    }
    await client.set(
      visitorKey(conversationId),
      encryptValue(JSON.stringify(merged)),
      "EX",
      TTL_SECONDS,
    );
  }

  async deleteSecrets(conversationId: string): Promise<void> {
    const client = redisService.getClient();
    if (!client) return;
    await client.del(key(conversationId), visitorKey(conversationId));
  }
}

export const conversationSecretService = new ConversationSecretService();
