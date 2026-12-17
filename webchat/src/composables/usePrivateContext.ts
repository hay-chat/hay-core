import { mergePrivateContext, sanitizePrivateContext } from "@/utils/privateContext";

// Module state, not a ref and not stored anywhere: see utils/privateContext.ts.
let store: Record<string, string> = {};

export function addPrivateContext(values: unknown): void {
  try {
    store = mergePrivateContext(store, sanitizePrivateContext(values));
  } catch {
    // Never throw on the host page.
  }
}

/** The request body fields that carry the values to the server, empty when there are none. */
export function privateContextBody(): { privateContext?: Record<string, string> } {
  return Object.keys(store).length > 0 ? { privateContext: store } : {};
}

/** For tests. */
export function resetPrivateContext(): void {
  store = {};
}
