/**
 * The signed-in customer the page told the widget about: the id, its expiry
 * and the signature the store's server computed (config, or later through
 * `window.HayChat.setCustomer` / `config.refreshCustomerIdentity`).
 *
 * A signature expires. The server has the last word on that (the visitor's
 * clock may be wrong), so the widget always sends what it holds; its own clock
 * only decides when to ask the page for a fresh one and when to warn. An
 * expired identity makes the visitor anonymous, nothing else: the chat works.
 */
import type { CustomerIdentity, HayChatConfig } from "@/types";

/** Ask the page for a fresh identity this long before the current one expires. */
const REFRESH_MARGIN_SECONDS = 60;

/** What setCustomer or a refresh gave; undefined = the config's own fields. */
let replaced: CustomerIdentity | null | undefined;
let refreshing: Promise<void> | null = null;
let warnedExpiry: number | null = null;

function usable(identity: unknown): CustomerIdentity | null {
  if (!identity || typeof identity !== "object") return null;
  const { customerExternalId, customerExternalIdSignature, customerExternalIdExpiresAt } =
    identity as Record<string, unknown>;
  if (typeof customerExternalId !== "string" || !customerExternalId) return null;
  if (typeof customerExternalIdSignature !== "string" || !customerExternalIdSignature) return null;
  if (customerExternalIdExpiresAt === undefined || customerExternalIdExpiresAt === null) {
    return { customerExternalId, customerExternalIdSignature };
  }
  if (!Number.isInteger(customerExternalIdExpiresAt)) return null;
  return {
    customerExternalId,
    customerExternalIdSignature,
    customerExternalIdExpiresAt: customerExternalIdExpiresAt as number,
  };
}

/**
 * window.HayChat.setCustomer: replace the signed-in customer (a fresh
 * signature, another customer after a login) or pass null after a logout.
 * Applies to conversations started from now on.
 */
export function setCustomer(identity: CustomerIdentity | null): void {
  replaced = usable(identity);
  if (identity && !replaced) {
    console.warn(
      "[Hay Webchat] setCustomer needs customerExternalId and customerExternalIdSignature; the visitor is anonymous.",
    );
  }
}

const secondsLeft = (identity: CustomerIdentity): number =>
  identity.customerExternalIdExpiresAt === undefined
    ? Infinity
    : identity.customerExternalIdExpiresAt - Date.now() / 1000;

function held(config: HayChatConfig): CustomerIdentity | null {
  return replaced !== undefined ? replaced : usable(config);
}

/** One call to the page at a time, however many requests are waiting for it. */
function refresh(config: HayChatConfig): Promise<void> {
  refreshing ??= Promise.resolve()
    .then(() => config.refreshCustomerIdentity?.())
    .then((fresh) => {
      if (fresh === null) replaced = null;
      else if (usable(fresh)) replaced = usable(fresh);
      else console.warn("[Hay Webchat] refreshCustomerIdentity returned no usable identity.");
    })
    .catch((error) => {
      console.warn("[Hay Webchat] refreshCustomerIdentity failed:", error);
    })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

/**
 * The identity fields for a request body, or `{}` for an anonymous visitor.
 * Close to (or past) its expiry, the page's `refreshCustomerIdentity` is asked
 * for a fresh one first. Never throws.
 */
export async function currentCustomerIdentity(
  config: HayChatConfig,
): Promise<CustomerIdentity | Record<string, never>> {
  let identity = held(config);
  if (
    identity &&
    secondsLeft(identity) <= REFRESH_MARGIN_SECONDS &&
    config.refreshCustomerIdentity
  ) {
    await refresh(config);
    identity = held(config);
  }
  if (!identity) return {};
  const expiresAt = identity.customerExternalIdExpiresAt;
  if (expiresAt !== undefined && secondsLeft(identity) <= 0 && warnedExpiry !== expiresAt) {
    warnedExpiry = expiresAt;
    console.warn(
      "[Hay Webchat] The customer identity signature has expired, so the visitor is treated as anonymous. " +
        "Sign a fresh one on your server and pass it with HayChat.setCustomer() or config.refreshCustomerIdentity.",
    );
  }
  return identity;
}
