// The widget's public options and browser API, as documented in
// https://hay.chat/docs/technical/webchat-embed/. The widget's own copy is
// webchat/src/types/index.ts; tests/index.test.mjs fails when the two drift.

export type ThemeMode = "light" | "dark" | "system";
export type LoadingMode = "eager" | "idle" | "interaction";

/** What an embedding page hears from the chat. Pass `{}` when it needs none of it. */
export interface EmbeddedOptions {
  /** Load with the chat closed; show it later with `open()`. */
  startClosed?: boolean;
  /** The chat is on screen and ready for a question. */
  onReady?: () => void;
  /** The visitor closed the chat. */
  onClose?: () => void;
  /** Replies that arrived while the chat was closed. */
  onUnread?: (count: number) => void;
}

/** The signed-in customer: what `signCustomerIdentity` (@hay-chat/server-sdk) returns. */
export interface CustomerIdentity {
  customerExternalId: string;
  customerExternalIdSignature: string;
  /** Unix seconds. Missing only in the deprecated form that never expires. */
  customerExternalIdExpiresAt?: number;
}

export interface HayChatConfig {
  /** The organization the chat belongs to. */
  organizationId: string;
  /** Hay server URL. The widget is loaded from `{baseUrl}/v1/webchat/widget.js`. */
  baseUrl: string;
  /** Header title when the assistant has no name. */
  widgetTitle?: string;
  /** Corner of the chat button. */
  position?: "left" | "right";
  /** Brand colour ("#rrggbb"). */
  brandColor?: string;
  /** Light, dark, or following the visitor's system. */
  themeMode?: ThemeMode;
  /** Logo shown in the header and on the home view. */
  logoUrl?: string | null;
  /** Heading of the home view. */
  homeHeading?: string | null;
  /** Start new conversations with the greeting message. */
  showGreeting?: boolean;
  greetingMessage?: string;
  /**
   * Short message shown next to the chat button until the visitor opens the
   * chat or dismisses it. An empty string shows none on this page. To set it
   * later (after a delay, on scroll...), call `setTeaserMessage`.
   */
  teaserMessage?: string;
  /** Ask for a 1–5 satisfaction rating when a conversation ends. */
  csatEnabled?: boolean;
  /** Question shown above the satisfaction rating. */
  csatQuestion?: string;
  /** Public context passed to the AI. Non-sensitive data only. */
  context?: Record<string, unknown>;
  /**
   * External ID of the signed-in user in your system. Links the conversation
   * to that customer only together with `customerExternalIdSignature`.
   */
  customerExternalId?: string;
  /**
   * When the signature stops working, in Unix seconds (at most 24 hours
   * ahead). Your server chooses it and signs it with the id.
   */
  customerExternalIdExpiresAt?: number;
  /**
   * The signature your server computed for the id and its expiry with the
   * organization's identity secret: `signCustomerIdentity` in
   * @hay-chat/server-sdk returns all three fields. Never compute it in the
   * browser. A signature of the id alone, with no expiry, is deprecated.
   */
  customerExternalIdSignature?: string;
  /**
   * Called when the signature is about to expire (or has) and the widget needs
   * the customer again. Fetch a fresh identity from your server and return it;
   * return null if the visitor signed out. If it fails the visitor is
   * anonymous, and the chat still works.
   */
  refreshCustomerIdentity?: () => CustomerIdentity | null | Promise<CustomerIdentity | null>;
  /** Widget language (e.g. "en-us", "pt-br"). The browser's language if omitted. */
  locale?: string;
  /**
   * Called when the visitor's first message creates a conversation. If it
   * returns a Promise, that first message is sent only once it resolves, so
   * your server can attach secrets first (see @hay-chat/server-sdk).
   */
  onConversationStarted?: (conversation: { id: string }) => void | Promise<void>;
  /**
   * Device storage consent. `"implicit"` (default) enables persistent storage
   * once the visitor sends their first message; `"strict"` waits for
   * `grantConsent()`.
   */
  consent?: "strict" | "implicit";
  /** Log widget diagnostics to the browser console. */
  debug?: boolean;
  /**
   * When the chat itself (everything but the button) is downloaded: once the
   * browser is idle (default), straight away, or only when the visitor reaches
   * for the button.
   */
  loading?: LoadingMode;
  /**
   * The chat is the whole page: no button and no teaser, always the
   * full-screen sheet. Show or hide it with `open()` and `close()`.
   */
  embedded?: EmbeddedOptions;
}

/**
 * A tool the page registers for the AI to call in the visitor's browser
 * (WebMCP shape). Needs "Allow page actions" in the dashboard.
 */
export interface PageTool {
  /** Letters, digits, `_` and `-`. */
  name: string;
  /** What the tool does and when to use it, for the AI. */
  description: string;
  /** JSON Schema of `execute`'s argument. Defaults to an open object. */
  inputSchema?: Record<string, unknown>;
  /** `readOnlyHint: true` for tools that only look or navigate. */
  annotations?: { readOnlyHint?: boolean };
  /**
   * Runs in the page. Return an MCP result (`{ content: [{ type: "text", text }] }`)
   * or any JSON value; throw (or return `isError: true`) to tell the AI it failed.
   */
  execute(args: Record<string, unknown>): unknown | Promise<unknown>;
}

/** `window.HayChat` once widget.js has run. */
export interface HayChatApi {
  addContext(key: string, value: unknown): void;
  addPrivateContext(values: Record<string, string>): void;
  setCustomer(identity: CustomerIdentity | null): void;
  grantConsent(): void;
  revokeConsent(): void;
  registerTool(tool: PageTool): void;
  unregisterTool(name: string): void;
  highlight(target: Element | string | null, label?: string): boolean;
  setTeaserMessage(message: string): void;
  open(): void;
  close(): void;
}
