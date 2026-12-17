/**
 * HayChat.addPrivateContext({ bearerToken }): values for the plugins to use when
 * they call the customer's API, never shown to the AI. They live in memory
 * only, in this module: not in the context sent to the AI, not in
 * localStorage, sessionStorage or IndexedDB, not in the debug log. After a
 * reload the page calls the method again.
 *
 * Being present is not proof of identity. The customer's API must validate the
 * token; a plain value such as a user id must not be trusted.
 */

// Same bounds as the server (server/services/private-context.ts), which has the last word.
const MAX_KEYS = 32;
const MAX_KEY_LENGTH = 128;
const MAX_VALUE_LENGTH = 8192;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** The string entries within bounds; anything else is ignored. Never throws. */
export function sanitizePrivateContext(input: unknown): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return clean;
  for (const key of Object.keys(input)) {
    if (Object.keys(clean).length >= MAX_KEYS) break;
    const value = (input as Record<string, unknown>)[key];
    if (key.length < 1 || key.length > MAX_KEY_LENGTH || UNSAFE_KEYS.has(key)) continue;
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_VALUE_LENGTH) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

/** Merge by key, last one wins, within the key cap (existing keys always update). */
export function mergePrivateContext(
  current: Record<string, string>,
  incoming: Record<string, string>,
): Record<string, string> {
  const merged = { ...current };
  for (const [key, value] of Object.entries(incoming)) {
    if (key in merged || Object.keys(merged).length < MAX_KEYS) merged[key] = value;
  }
  return merged;
}
