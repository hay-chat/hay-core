import type { FormSchema } from "@hay/form-schema";

/** The signed-in customer: what `signCustomerIdentity` (@hay-chat/server-sdk) returns. */
export interface CustomerIdentity {
  customerExternalId: string;
  customerExternalIdSignature: string;
  /** Unix seconds. Missing only in the deprecated form that never expires. */
  customerExternalIdExpiresAt?: number;
}

export interface HayChatConfig {
  organizationId: string;
  baseUrl: string;
  widgetTitle?: string;
  position?: "left" | "right";
  /** Brand colour ("#rrggbb"); overrides the one in Settings > Webchat (the dashboard preview sets it). */
  brandColor?: string;
  /** Light, dark, or following the visitor's system; overrides the one in Settings > Webchat. */
  themeMode?: ThemeMode;
  showGreeting?: boolean;
  greetingMessage?: string;
  /**
   * Short message shown next to the chat button until the visitor opens the
   * chat or dismisses it. Overrides the one set in Settings > Webchat; an empty
   * string shows none on this page. With `loading: 'interaction'` the settings
   * are not fetched up front, so only a message given here shows. To set it
   * later (after a delay, on scroll...), call `window.HayChat.setTeaserMessage`.
   */
  teaserMessage?: string;
  /** Whether to show a 1–5 satisfaction rating when a conversation ends. Populated from public config. */
  csatEnabled?: boolean;
  /** Question shown above the satisfaction rating. Populated from public config. */
  csatQuestion?: string;
  /** Public context passed to the AI prompt. Safe for non-sensitive data only. */
  context?: Record<string, unknown>;
  /**
   * External ID of the logged-in user in your system. Links the conversation to
   * that customer only together with `customerExternalIdSignature`; unsigned,
   * the visitor is treated as anonymous.
   */
  customerExternalId?: string;
  /**
   * When `customerExternalIdSignature` stops working, in Unix seconds. Your
   * server chooses it (at most 24 hours ahead) and signs it with the id. After
   * it the visitor is anonymous until the page gives a fresh signature
   * (`refreshCustomerIdentity` or `window.HayChat.setCustomer`).
   */
  customerExternalIdExpiresAt?: number;
  /**
   * The signature your server computed for `customerExternalId` and
   * `customerExternalIdExpiresAt` with the organization's identity secret
   * (Channels > Webchat > Install); `signCustomerIdentity` in
   * @hay-chat/server-sdk returns all three. Never compute it in the browser:
   * the secret must not be exposed. A signature of the id alone, with no
   * expiry, is deprecated.
   */
  customerExternalIdSignature?: string;
  /**
   * Called when the signature is about to expire (or has) and the widget needs
   * the customer again, typically much later on a page that stayed open. Fetch
   * a fresh identity from your server and return it; return null if the visitor
   * signed out. If it fails, the visitor is anonymous, and the chat still works.
   */
  refreshCustomerIdentity?: () => CustomerIdentity | null | Promise<CustomerIdentity | null>;
  /** Locale for widget UI strings (e.g. "en-us", "pt-br", "fr-fr"). Auto-detected from browser if omitted. */
  locale?: string;
  /**
   * Called after a conversation is created, which happens when the visitor
   * sends their first message (opening the widget creates nothing). Use this
   * to attach server-side secrets. If it returns a Promise, that first message
   * is sent only once it resolves.
   */
  onConversationStarted?: (conversation: { id: string }) => void | Promise<void>;
  /** Agent name displayed in the header. Populated from public config. */
  agentName?: string;
  /** The AI assistant's avatar image URL (relative path). Populated from public config. */
  agentAvatarUrl?: string;
  /**
   * ePrivacy consent mode for device storage.
   * - `'implicit'` (default): persistent storage (localStorage, IndexedDB) is
   *   enabled automatically once the visitor sends their first message, unless
   *   the host calls `window.HayChat.revokeConsent()`.
   * - `'strict'`: persistent storage is only enabled after the host calls
   *   `window.HayChat.grantConsent()` (e.g. from a cookie banner's Accept).
   * In both modes, no device storage is touched before the first user message,
   * unless `grantConsent()` is called earlier in the page lifecycle.
   */
  consent?: "strict" | "implicit";
  /** Log widget diagnostics to the browser console. Off by default. */
  debug?: boolean;
  /**
   * When the chat itself (everything but the button) is downloaded.
   * - `'idle'` (default): once the page has finished loading and the browser
   *   is idle, or earlier if the visitor reaches for the button.
   * - `'eager'`: straight away.
   * - `'interaction'`: only when the visitor hovers, focuses, touches or
   *   clicks the button. Nothing at all is fetched before that, not even the
   *   widget settings, so a disabled widget shows its button until then.
   * A visitor with a conversation in progress in this tab always gets it
   * straight away, so replies show on the badge.
   */
  loading?: LoadingMode;
  /** The shop's logo; overrides the one in Settings > Webchat (the dashboard preview sets it). */
  logoUrl?: string | null;
  /** Home view heading; overrides the one in Settings > Webchat (the dashboard preview sets it). */
  homeHeading?: string | null;
  /** The assistant's icon when it has no avatar picture; overrides Settings > Webchat. */
  agentAvatarPreset?: AssistantAvatarPreset;
  /** The chat button's icon; overrides Settings > Webchat. "custom" needs `launcherIconUrl`. */
  launcherIcon?: LauncherIcon;
  /** Whether a preset button icon is drawn solid or as an outline. */
  launcherIconStyle?: LauncherIconStyle;
  /** The merchant's own button icon (an image), shown in white. */
  launcherIconUrl?: string | null;
  /**
   * The dashboard's live preview (C4): the widget opens straight away on sample
   * content, and never calls the server, stores anything or opens a socket.
   */
  preview?: PreviewOptions;
  /**
   * The chat is the whole page, as in a mobile app's WebView (see
   * packages/react-native): no button and no teaser, always the full-screen
   * sheet, open from the start. Show or hide it with `window.HayChat.open()`
   * and `window.HayChat.close()`.
   */
  embedded?: EmbeddedOptions;
}

/** What an embedding app hears from the chat. Pass `{}` when it needs none of it. */
export interface EmbeddedOptions {
  /** Load with the chat closed; the app shows it later with `window.HayChat.open()`. */
  startClosed?: boolean;
  /** The chat is on screen and ready for a question. */
  onReady?: () => void;
  /** The visitor closed the chat: the app should take its screen away. */
  onClose?: () => void;
  /** Replies that arrived while the chat was closed. */
  onUnread?: (count: number) => void;
}

export type AssistantAvatarPreset = "sparkle" | "sparkles" | "robot";
export type LauncherIcon =
  | "chat"
  | "sparkle"
  | "robot"
  | "question"
  | "lifebuoy"
  | "headset"
  | "agent"
  | "operator"
  | "smiley"
  | "bubble"
  | "custom";
export type LauncherIconStyle = "filled" | "outline";

/** What the dashboard's live preview shows. */
export interface PreviewOptions {
  /** "closed" shows the chat button (and the teaser) with the chat closed. */
  state: "home" | "chat" | "ended" | "closed";
  /** "mobile" forces the full-screen sheet, "desktop" the floating window. */
  device: "desktop" | "mobile";
}

export type LoadingMode = "eager" | "idle" | "interaction";

export type ThemeMode = "light" | "dark" | "system";

/** A person who can take over the conversation, shown in the header. */
export interface TeamMember {
  firstName: string;
  avatarUrl: string | null;
}

/** `webchat.getPublicConfig` response, fetched by the loader. */
export interface PublicConfig {
  enabled?: boolean;
  widgetTitle?: string | null;
  /** The organization's display name ("Support team · {name}"). */
  organizationName?: string | null;
  position?: "left" | "right";
  showGreeting?: boolean;
  greetingMessage?: string | null;
  agentName?: string | null;
  agentAvatarUrl?: string | null;
  /** The assistant's icon when it has no avatar picture. */
  agentAvatarPreset?: AssistantAvatarPreset;
  launcherIcon?: LauncherIcon;
  launcherIconStyle?: LauncherIconStyle;
  /** Set when launcherIcon is "custom". */
  launcherIconUrl?: string | null;
  /** Hex "#rrggbb"; the widget applies the brand-colour rule (utils/brandColor). */
  brandColor?: string;
  themeMode?: ThemeMode;
  /** The webchat logo, else the organization logo, else null. */
  logoUrl?: string | null;
  /** Home view heading; null = the localized default. */
  homeHeading?: string | null;
  /** Up to 2 people who can take over (only when handoff is on). */
  team?: TeamMember[];
  /** Whether AI replies carry the AI label (D14-6). Missing = shown. */
  aiLabelShown?: boolean;
  /** The org's label text; null = the localized default. */
  aiLabelText?: string | null;
  /** Whether to ask for a 1–5 satisfaction rating when a conversation ends. */
  csatEnabled?: boolean;
  /** Question shown above the satisfaction rating; null = the localized default. */
  csatQuestion?: string | null;
  /** Plugin contributions this widget advertised support for (never code). */
  contributions?: WidgetContribution[];
  /** The org's pre-chat form, asked before the first message. */
  preChatForm?: FormSchema | null;
  /** Message shown next to the button before the chat is opened; null = none. */
  teaserMessage?: string | null;
}

/** A declarative plugin contribution, rendered by the widget's own code. */
export type WidgetContribution = ChallengeContribution | CartContribution;

export interface ChallengeContribution {
  id: string;
  type: "challenge@1";
  props: { provider: string; mode: "invisible" | "challenge_all" };
}

/** How to add a product to the cart of the store the widget is on. */
export interface CartContribution {
  id: string;
  type: "cart@1";
  /** The catalog source these requests are for (a product's `source`). */
  source: string;
  props: {
    addPath: string;
    addBody: string;
    checkoutPath: string;
    tokenPath?: string;
    tokenResponseHeader?: string;
    tokenRequestHeader?: string;
    /** JSON array (as text) of DOM events fired on the page after a successful add. */
    afterAddEvents?: string;
    /** Dotted name of a page global holding the storefront's root path ("/en-ca/"). */
    rootPathGlobal?: string;
  };
}

/** The loader's button, driven by the chat once it is mounted. */
export interface LauncherBridge {
  setOpen(open: boolean): void;
  setUnread(count: number): void;
  /** Focus the button (the chat was closed). */
  focus(): void;
  /** The chat is a full-screen sheet (phones, or the mobile preview): the button hides while it is open. */
  setSheet(sheet: boolean): void;
}

/**
 * A tool the host page registers for the AI to call in the visitor's browser
 * (WebMCP shape, so `navigator.modelContext.registerTool` takes the same object).
 */
export interface PageTool {
  /** Letters, digits, `_` and `-`; the AI sees it as `page:<name>`. */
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

/** Minimal `navigator.modelContext` (WebMCP draft) the widget fills in or tees into. */
export interface ModelContext {
  registerTool(tool: PageTool): void;
  unregisterTool(name: string): void;
  /** Replace every tool registered through this object (WebMCP `provideContext`). */
  provideContext(context: { tools?: PageTool[] }): void;
  clearContext(): void;
}

/** A host API call made before the chat chunk loaded, replayed in order. */
export type HostCall =
  | { name: "addContext"; args: [key: string, value: unknown] }
  | { name: "setCustomer"; args: [identity: CustomerIdentity | null] }
  | { name: "grantConsent"; args: [] }
  | { name: "revokeConsent"; args: [] }
  | { name: "registerTool"; args: [tool: PageTool] }
  | { name: "unregisterTool"; args: [name: string] }
  | { name: "provideContext"; args: [context: { tools?: PageTool[] }] };

/** Contract between widget.js (the loader) and the chat chunk. */
export interface ChatMountOptions {
  container: HTMLElement;
  config: HayChatConfig;
  publicConfig: PublicConfig | null;
  launcher: LauncherBridge;
  hostCalls: HostCall[];
  /** Live object: widget.js keeps adding to it (utils/privateContext.ts). */
  privateContext: Record<string, string>;
  /** The visitor clicked the button while the chat was loading. */
  open: boolean;
}

export interface ChatHandle {
  toggle(): void;
}

/** A file on a message (photo, PDF...). `url` is a signed link that expires. */
export interface Attachment {
  id: string;
  name: string;
  url: string;
  type: string;
  size: number;
}

export interface Message {
  id: string;
  content: string;
  sender: "user" | "agent";
  timestamp: number;
  metadata?: Record<string, unknown>;
  isGreeting?: boolean;
  /** Original message type from server (BotAgent, HumanAgent, Customer, etc.) */
  agentType?: string;
  /** Human agent name when message is from a HumanAgent */
  senderName?: string;
  attachments?: Attachment[];
}

/** A product card as the server sends it (a `recommend_products` result item). */
export interface RecommendedProduct {
  id: string;
  /** The catalog the product came from. */
  source?: string;
  title: string;
  sourceUrl?: string;
  imageUrl?: string;
  available?: boolean;
  options?: Array<{ name: string; values: string[] }>;
  topVariant?: {
    price?: string | number;
    compareAtPrice?: string | number;
    currency?: string;
    buyUrl?: string;
    /** The store cart's id for this variant, when it can be added from the chat. */
    cartItemId?: string;
  };
}

/** What the shopper clicked on a product card. */
export type ProductClickType = "card_click" | "buy_click" | "cart_add";

/** A row of the home view's "Your conversations" (`publicConversations.listMine`). */
export interface VisitorConversation {
  id: string;
  status: "open" | "closed";
  lastMessagePreview: string;
  /** ISO time. */
  lastMessageAt: string;
  /** The assistant's or a team member's name; null when the visitor wrote last. */
  lastSenderName: string | null;
  /** False for a signed-in customer's conversation from another browser: listed, not openable. */
  resumable: boolean;
}

/** How far a visitor message got (`message_ack`). */
export type DeliveryStatus = "received" | "delivered";

/** A link the AI used for its answer (`metadata.sources`). */
export interface AnswerSource {
  title: string;
  url: string;
}

/** The AI is running a tool (`agent_activity`): the label while it runs, then the done label. */
export interface AgentActivity {
  running: boolean;
  label: string;
  doneLabel: string;
}

/** Shown under the input when the server refuses a message; `text` goes back into the input. */
export interface SendFailure {
  reason:
    | "sendFailed"
    | "messageTooLong"
    | "fileTooLarge"
    | "fileType"
    | "fileFailed"
    | "verificationFailed";
  text: string;
}

declare global {
  interface Window {
    HayChat?: {
      config?: HayChatConfig;
      addContext?: (key: string, value: unknown) => void;
      /**
       * Hand Hay a private value, typically the signed-in user's bearer token:
       * `addPrivateContext({ bearerToken: token })`. Plugins can use it when they
       * call your API; the AI never sees it. String values only. Repeated calls
       * merge by key (last one wins), so call it again when the token refreshes.
       * Kept in memory only: call it again after a page reload. Being present is
       * not proof of identity: your API must validate the token.
       */
      addPrivateContext?: (values: Record<string, string>) => void;
      /**
       * Replace the signed-in customer: a fresh signature before the old one
       * expires, another customer after a login, or null after a logout.
       * Applies to conversations started from now on.
       */
      setCustomer?: (identity: CustomerIdentity | null) => void;
      /** Signal visitor consent (typically from a host-site cookie banner). Unlocks persistent storage. */
      grantConsent?: () => void;
      /** Withdraw visitor consent. Wipes persistent `hay-*` storage; session state stays until tab close. */
      revokeConsent?: () => void;
      /**
       * Tools pushed before widget.js ran (`(window.HayChat.tools ||= []).push(tool)`);
       * after that, pushing registers straight away.
       */
      tools?: PageTool[] | { push: (...tools: PageTool[]) => void };
      /** Register a page tool (WebMCP shape) the AI may call in this browser. */
      registerTool?: (tool: PageTool) => void;
      unregisterTool?: (name: string) => void;
      /**
       * Draw the AI's orange highlight around an element (selector or element)
       * with an optional label; call it from a tool while it acts on the page.
       */
      highlight?: (target: Element | string | null, label?: string) => boolean;
      /**
       * Show (or replace) the message next to the chat button, from the moment
       * widget.js has run; an empty string removes it. It shows even if the
       * visitor dismissed an earlier one, but not while the chat is open.
       */
      setTeaserMessage?: (message: string) => void;
      /** Embedded chat only (`config.embedded`): show the chat. */
      open?: () => void;
      /** Embedded chat only (`config.embedded`): hide the chat; replies count as unread. */
      close?: () => void;
    };
  }
  interface Navigator {
    modelContext?: ModelContext;
  }
}
