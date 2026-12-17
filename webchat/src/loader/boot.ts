import { resolveLocale } from "@/i18n/resolve";
import type {
  ChatHandle,
  ChatMountOptions,
  HayChatConfig,
  LauncherBridge,
  PublicConfig,
} from "@/types";
import { privateContext } from "@/utils/privateContext";
import { installHostApi } from "./hostApi";
import { launcherLabels } from "./labels";
import { buttonIcon, createLauncher } from "./launcher";
import { fetchPublicConfig } from "./publicConfig";

/** Longest the button stays hidden waiting for the merchant's colour. */
const APPEARANCE_WAIT_MS = 2000;

export interface ChatModule {
  mountChat(options: ChatMountOptions): Promise<ChatHandle>;
}

/**
 * The visitor already chatted in this tab. Only the chat writes this key, and
 * only after the visitor's first message (see useConsent), so reading it
 * stores nothing and touches nothing for visitors who never chatted.
 */
function hasConversationInTab(): boolean {
  try {
    return sessionStorage.getItem("hay-conversation-id") !== null;
  } catch {
    return false;
  }
}

/** After the page's load event, when the browser is idle (or after 3 s). */
function whenIdle(callback: () => void): void {
  const schedule = () => {
    if ("requestIdleCallback" in window) window.requestIdleCallback(callback, { timeout: 3000 });
    else setTimeout(callback, 1500);
  };
  if (document.readyState === "complete") schedule();
  else window.addEventListener("load", schedule, { once: true });
}

/**
 * Paint the button straight away and load the chat according to
 * `config.loading`. Returns a promise for the mounted chat, for tests.
 */
export function boot(
  config: HayChatConfig,
  loadChat: () => Promise<ChatModule>,
): { chatReady: () => Promise<ChatHandle | null> } {
  if (!config.organizationId) console.error("[Hay Webchat] organizationId is required in config");
  if (!config.baseUrl) console.error("[Hay Webchat] baseUrl is required in config");
  if (config.preview) return bootPreview(config, loadChat);
  if (config.embedded) return bootEmbedded(config, loadChat);

  const hostCalls = installHostApi();
  const launcher = createLauncher(config, launcherLabels[resolveLocale(config.locale)]);

  // The teaser invites a first conversation, so a visitor who already has one
  // in this tab is not shown it. The page's own message (even an empty one)
  // wins over the one from the settings.
  const wantsTeaser = !hasConversationInTab();
  let pageSetTeaser = config.teaserMessage !== undefined;
  if (wantsTeaser && config.teaserMessage) launcher.showTeaser(config.teaserMessage);
  // Asked for by the page just now, so it shows whatever happened before.
  (window.HayChat ??= {}).setTeaserMessage = (message) => {
    pageSetTeaser = true;
    launcher.showTeaser(String(message ?? ""), true);
  };

  const mode = hasConversationInTab() ? "eager" : (config.loading ?? "idle");

  // The button takes the merchant's colour from the settings. When the settings
  // are fetched straight away (idle, eager) and the page set no colour, the
  // button waits for them (or APPEARANCE_WAIT_MS) instead of flashing the
  // default colour first. "interaction" fetches nothing up front, so it paints
  // at once, in the page's colour or the default.
  const waitForAppearance = mode !== "interaction" && !config.brandColor;
  let appearanceTimer: ReturnType<typeof setTimeout> | undefined;
  if (waitForAppearance) {
    launcher.setPending(true);
    appearanceTimer = setTimeout(() => launcher.setPending(false), APPEARANCE_WAIT_MS);
  }

  let publicConfig: Promise<PublicConfig | null> | null = null;
  const getPublicConfig = () =>
    (publicConfig ??= fetchPublicConfig(config).then((settings) => {
      // The page's own colour, theme and corner win over the settings.
      launcher.setAppearance(
        config.brandColor ?? settings?.brandColor,
        config.themeMode ?? settings?.themeMode,
      );
      if (!config.position && settings?.position) launcher.setPosition(settings.position);
      if (!config.launcherIcon && settings?.launcherIcon) launcher.setIcon(buttonIcon(settings));
      clearTimeout(appearanceTimer);
      launcher.setPending(false);
      if (wantsTeaser && !pageSetTeaser && settings?.teaserMessage) {
        launcher.showTeaser(settings.teaserMessage);
      }
      return settings;
    }));

  // Widget turned off (or organization suspended): remove the button.
  let disabled = false;
  const checkEnabled = async () => {
    if ((await getPublicConfig())?.enabled === false) {
      disabled = true;
      launcher.remove();
    }
    return !disabled;
  };

  let handle: ChatHandle | null = null;
  let wantOpen = false;
  let chat: Promise<ChatHandle | null> | null = null;

  const startChat = (urgent = false): Promise<ChatHandle | null> =>
    (chat ??= (async () => {
      if (disabled) return null;
      // When the chat is needed now (click, eager, a conversation in this tab),
      // fetch the settings and the chunk side by side. Otherwise (idle) ask the
      // settings first, so a disabled widget never downloads the chat.
      const chunk = urgent || wantOpen ? loadChat() : null;
      if (!(await checkEnabled())) return null;
      const module = await (chunk ?? loadChat());
      handle = await module.mountChat({
        container: launcher.chatContainer,
        config,
        publicConfig: await getPublicConfig(),
        launcher,
        hostCalls,
        privateContext,
        open: wantOpen,
      });
      return handle;
    })()
      .catch((error) => {
        console.error("[Hay Webchat] Failed to load the chat:", error);
        chat = null; // a later click tries again
        return null;
      })
      .finally(() => launcher.setBusy(false)));

  launcher.button.addEventListener("click", () => {
    if (handle) {
      handle.toggle();
      return;
    }
    wantOpen = true;
    launcher.hideTeaser();
    launcher.setBusy(true);
    void startChat();
  });

  // Intent: the visitor is reaching for the button, so start downloading.
  const onIntent = () => void startChat(true);
  launcher.button.addEventListener("pointerenter", onIntent, { once: true });
  launcher.button.addEventListener("focus", onIntent, { once: true });
  launcher.button.addEventListener("touchstart", onIntent, { once: true, passive: true });

  if (mode === "eager") {
    void startChat(true);
  } else if (mode === "idle") {
    void checkEnabled();
    whenIdle(() => void startChat());
  }
  // "interaction": nothing is fetched until the visitor reaches for the button.

  return { chatReady: () => chat ?? Promise.resolve(null) };
}

/**
 * The chat as a whole page (`config.embedded`), for a mobile app's WebView:
 * nothing waits for a button, so the settings and the chat load side by side
 * and the chat opens as a full-screen sheet. The app is told about a close and
 * the unread count, and shows or hides the chat with window.HayChat.open/close.
 */
function bootEmbedded(
  config: HayChatConfig,
  loadChat: () => Promise<ChatModule>,
): { chatReady: () => Promise<ChatHandle | null> } {
  const events = config.embedded ?? {};
  const hostCalls = installHostApi();
  const launcher = createLauncher(config, launcherLabels[resolveLocale(config.locale)]);
  launcher.root.setAttribute("data-embedded", "");

  let handle: ChatHandle | null = null;
  let isOpen = false;
  // What the app last asked for; applied at mount when it asked before that.
  let wantOpen = !events.startClosed;
  const show = (open: boolean) => {
    wantOpen = open;
    if (handle && isOpen !== open) handle.toggle();
  };
  const hayChat = (window.HayChat ??= {});
  hayChat.open = () => show(true);
  hayChat.close = () => show(false);

  const bridge: LauncherBridge = {
    setOpen(open) {
      const wasOpen = isOpen;
      isOpen = open;
      wantOpen = open;
      if (wasOpen && !open) events.onClose?.();
    },
    setUnread: (count) => events.onUnread?.(count),
    setSheet: launcher.setSheet,
    focus() {},
  };

  const chat = Promise.all([loadChat(), fetchPublicConfig(config)])
    .then(async ([module, settings]) => {
      if (settings?.enabled === false) {
        launcher.remove();
        return null;
      }
      launcher.setAppearance(
        config.brandColor ?? settings?.brandColor,
        config.themeMode ?? settings?.themeMode,
      );
      handle = await module.mountChat({
        container: launcher.chatContainer,
        config,
        publicConfig: settings,
        launcher: bridge,
        hostCalls,
        privateContext,
        open: wantOpen,
      });
      events.onReady?.();
      return handle;
    })
    .catch((error) => {
      console.error("[Hay Webchat] Failed to load the chat:", error);
      return null;
    });
  return { chatReady: () => chat };
}

/**
 * The dashboard's live preview (C4), in a sandboxed iframe with no origin of
 * its own: the chat opens straight away on the config it was given. Nothing
 * is fetched but the chat's own files, and nothing is stored.
 */
function bootPreview(
  config: HayChatConfig,
  loadChat: () => Promise<ChatModule>,
): { chatReady: () => Promise<ChatHandle | null> } {
  const launcher = createLauncher(config, launcherLabels[resolveLocale(config.locale)]);
  // "closed" previews the button (and the teaser) with the chat not open yet.
  const open = config.preview?.state !== "closed";
  if (!open && config.teaserMessage) launcher.showTeaser(config.teaserMessage);
  let handle: ChatHandle | null = null;
  const chat = loadChat()
    .then((module) =>
      module.mountChat({
        container: launcher.chatContainer,
        config,
        publicConfig: null,
        launcher,
        hostCalls: [],
        privateContext: {},
        open,
      }),
    )
    .then((mounted) => (handle = mounted))
    .catch((error) => {
      console.error("[Hay Webchat] Failed to load the chat preview:", error);
      return null;
    })
    .finally(notifyPreviewReady);
  launcher.button.addEventListener("click", () => handle?.toggle());
  return { chatReady: () => chat };
}

/**
 * Tells the dashboard the preview has painted, so it can swap the new frame in
 * over the old one instead of showing a blank page while the widget loads.
 */
export const PREVIEW_READY_MESSAGE = "hay-webchat:preview-ready";
function notifyPreviewReady() {
  if (window.parent === window) return;
  // Two frames: the first lays the chat out, the second has painted it.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => window.parent.postMessage({ type: PREVIEW_READY_MESSAGE }, "*")),
  );
}
