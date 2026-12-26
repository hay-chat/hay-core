import type { CustomerIdentity, HayChatApi, HayChatConfig, PageTool } from "./types.js";

export type {
  CustomerIdentity,
  EmbeddedOptions,
  HayChatApi,
  HayChatConfig,
  LoadingMode,
  PageTool,
  ThemeMode,
} from "./types.js";

type Host = { HayChat?: Partial<HayChatApi> & { config?: HayChatConfig } };
type Call = (api: Partial<HayChatApi>) => void;

let loading: Promise<void> | undefined;
let ready = false;
const pending: Call[] = [];

const inBrowser = () => typeof window !== "undefined" && typeof document !== "undefined";
const host = () => window as unknown as Host;

/**
 * Load the chat on this page. Call it once, in the browser: the widget reads
 * its config when it loads, so a second call changes nothing and returns the
 * first call's promise. On the server (SSR) it does nothing.
 *
 * Resolves when the widget script has run; rejects if it could not be loaded,
 * after which `init` can be called again.
 */
export function init(config: HayChatConfig): Promise<void> {
  if (!inBrowser()) return Promise.resolve();
  if (loading) return loading;
  if (!config?.organizationId) throw new Error("@hay-chat/web: organizationId is required");
  if (!config.baseUrl) throw new Error("@hay-chat/web: baseUrl is required");

  // The page already has the script tag from the dashboard: use that widget
  // instead of loading a second one.
  if (typeof host().HayChat?.addContext === "function") {
    onLoaded();
    return (loading = Promise.resolve());
  }
  const tag = document.querySelector('script[src*="/v1/webchat/widget.js"]');
  if (tag) {
    return (loading = new Promise<void>((resolve) => {
      tag.addEventListener("load", () => {
        onLoaded();
        resolve();
      });
    }));
  }

  host().HayChat = { ...host().HayChat, config };
  const src = `${withoutTrailingSlashes(config.baseUrl)}/v1/webchat/widget.js`;
  loading = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => {
      onLoaded();
      resolve();
    };
    script.onerror = () => {
      script.remove();
      loading = undefined;
      reject(new Error(`@hay-chat/web: could not load ${src}`));
    };
    document.head.appendChild(script);
  });
  return loading;
}

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/**
 * widget.js installs its API when it starts, which is at DOMContentLoaded if
 * it ran before the page had a body. Its listener was added before this one,
 * so by the time this runs the API is there.
 */
function onLoaded(): void {
  const flush = () => {
    ready = true;
    for (const call of pending.splice(0)) call(host().HayChat ?? {});
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", flush, { once: true });
  } else {
    flush();
  }
}

/** Run now if the widget is loaded, else when it is. Nothing on the server. */
function call(run: Call): void {
  if (!inBrowser()) return;
  if (ready) run(host().HayChat ?? {});
  else pending.push(run);
}

/** Add or update public context the AI can read. */
export function addContext(key: string, value: unknown): void {
  call((api) => api.addContext?.(key, value));
}

/**
 * Hand plugins private values, such as the signed-in user's bearer token, that
 * the AI never sees. String values only; repeated calls merge by key. Kept in
 * memory only: call it again after a page reload.
 */
export function addPrivateContext(values: Record<string, string>): void {
  call((api) => api.addPrivateContext?.(values));
}

/**
 * Replace the signed-in customer: a fresh signature before the old one
 * expires, another customer after a login, or null after a logout.
 */
export function setCustomer(identity: CustomerIdentity | null): void {
  call((api) => api.setCustomer?.(identity));
}

/** Signal the visitor's consent for device storage, e.g. from a cookie banner. */
export function grantConsent(): void {
  call((api) => api.grantConsent?.());
}

/** Withdraw consent. Wipes the widget's persistent storage. */
export function revokeConsent(): void {
  call((api) => api.revokeConsent?.());
}

/** Register a page tool the AI may call in this browser. */
export function registerTool(tool: PageTool): void {
  call((api) => api.registerTool?.(tool));
}

export function unregisterTool(name: string): void {
  call((api) => api.unregisterTool?.(name));
}

/** Show or replace the message next to the chat button; an empty string removes it. */
export function setTeaserMessage(message: string): void {
  call((api) => api.setTeaserMessage?.(message));
}

/** Embedded chat only (`config.embedded`): show the chat. */
export function open(): void {
  call((api) => api.open?.());
}

/** Embedded chat only (`config.embedded`): hide the chat; replies count as unread. */
export function close(): void {
  call((api) => api.close?.());
}

/**
 * Draw the AI's highlight around an element (selector or element) with an
 * optional label; call it from a page tool while it acts on the page. Returns
 * false when nothing was highlighted, which includes before the chat is loaded.
 */
export function highlight(target: Element | string | null, label?: string): boolean {
  if (!inBrowser() || !ready) return false;
  return host().HayChat?.highlight?.(target, label) ?? false;
}
