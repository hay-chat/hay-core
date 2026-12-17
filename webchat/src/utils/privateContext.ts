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

/**
 * The page's values. widget.js owns this object and adds to it; the chat gets a
 * reference when it mounts (ChatMountOptions.privateContext), so it always
 * sends the latest values without carrying this code.
 */
export const privateContext: Record<string, string> = {};

/**
 * window.HayChat.addPrivateContext: add the usable entries of `values`, last
 * one wins, and ignore the rest. Never throws. The server has the last word
 * (server/services/private-context.ts): same bounds, and unsafe key names.
 */
export function addPrivateContext(values: unknown): void {
  try {
    if (!values || typeof values !== "object") return;
    for (const [key, value] of Object.entries(values)) {
      if (!key || key.length > 128) continue;
      if (typeof value !== "string" || !value || value.length > 8192) continue;
      if (key in privateContext || Object.keys(privateContext).length < 32) {
        privateContext[key] = value;
      }
    }
  } catch {
    // A getter on the host page that throws.
  }
}
