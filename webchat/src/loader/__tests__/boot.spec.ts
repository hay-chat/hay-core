import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { boot, type ChatModule } from "../boot";
import type { ChatMountOptions, HayChatConfig } from "@/types";

/**
 * widget.js paints the button right away and loads the chat chunk according to
 * `loading` (D12-6 / D12-7). These tests drive the loader with a fake chunk.
 */

const config: HayChatConfig = { organizationId: "org-1", baseUrl: "https://api.example.test" };

function fakeChunk() {
  const toggle = vi.fn();
  const mountChat = vi.fn(async (_options: ChatMountOptions) => ({ toggle }));
  const loadChat = vi.fn(async (): Promise<ChatModule> => ({ mountChat }));
  return { loadChat, mountChat, toggle };
}

function mockPublicConfig(data: unknown, ok = true) {
  const fn = vi.fn(async () => ({
    ok,
    status: ok ? 200 : 500,
    statusText: "",
    json: async () => ({ result: { data } }),
  }));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

const button = () => document.querySelector<HTMLButtonElement>("button.hay-chat-button");

describe("widget loader", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
    delete window.HayChat;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("idle (default): paints the button at once, loads the chat when the browser is idle", async () => {
    const fetchMock = mockPublicConfig({ enabled: true });
    const chunk = fakeChunk();

    const loader = boot(config, chunk.loadChat);

    expect(button()).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1); // settings, to know whether to show at all
    expect(chunk.loadChat).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3000);
    expect(chunk.loadChat).toHaveBeenCalledTimes(1);
    await loader.chatReady();
    expect(chunk.mountChat).toHaveBeenCalledWith(
      expect.objectContaining({ open: false, publicConfig: { enabled: true } }),
    );
  });

  it("eager: loads the chat straight away", async () => {
    mockPublicConfig({ enabled: true });
    const chunk = fakeChunk();
    boot({ ...config, loading: "eager" }, chunk.loadChat);
    expect(chunk.loadChat).toHaveBeenCalledTimes(1);
  });

  it("interaction: fetches nothing until the visitor reaches for the button", async () => {
    const fetchMock = mockPublicConfig({ enabled: true });
    const chunk = fakeChunk();
    const loader = boot({ ...config, loading: "interaction" }, chunk.loadChat);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(chunk.loadChat).not.toHaveBeenCalled();

    button()!.dispatchEvent(new Event("pointerenter"));
    await loader.chatReady();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(chunk.mountChat).toHaveBeenCalledWith(expect.objectContaining({ open: false }));
  });

  it("a click before the chat loaded opens it once mounted; later clicks toggle it", async () => {
    mockPublicConfig({ enabled: true });
    const chunk = fakeChunk();
    const loader = boot({ ...config, loading: "interaction" }, chunk.loadChat);

    button()!.click();
    expect(button()!.getAttribute("aria-busy")).toBe("true");
    await loader.chatReady();
    await vi.advanceTimersByTimeAsync(0);
    expect(chunk.mountChat).toHaveBeenCalledWith(expect.objectContaining({ open: true }));
    expect(button()!.hasAttribute("aria-busy")).toBe(false);

    button()!.click();
    expect(chunk.toggle).toHaveBeenCalledTimes(1);
    expect(chunk.loadChat).toHaveBeenCalledTimes(1);
  });

  it("removes the button and never downloads the chat when the widget is disabled", async () => {
    mockPublicConfig({ enabled: false });
    const chunk = fakeChunk();
    boot(config, chunk.loadChat);

    await vi.advanceTimersByTimeAsync(5000);
    expect(document.getElementById("hay-webchat-root")).toBeNull();
    expect(chunk.loadChat).not.toHaveBeenCalled();
  });

  it("idle: waits for the settings before downloading, even when the browser is idle first", async () => {
    globalThis.fetch = vi.fn(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                ok: true,
                status: 200,
                statusText: "",
                json: async () => ({ result: { data: { enabled: false } } }),
              }),
            10_000,
          ),
        ),
    ) as unknown as typeof fetch;
    const chunk = fakeChunk();
    boot(config, chunk.loadChat);

    await vi.advanceTimersByTimeAsync(5000); // idle has fired, settings still pending
    expect(chunk.loadChat).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(document.getElementById("hay-webchat-root")).toBeNull();
    expect(chunk.loadChat).not.toHaveBeenCalled();
  });

  it("keeps the button when the settings request fails (network blip)", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const chunk = fakeChunk();
    const loader = boot(config, chunk.loadChat);

    await vi.advanceTimersByTimeAsync(3000);
    await loader.chatReady();
    expect(button()).not.toBeNull();
    expect(chunk.mountChat).toHaveBeenCalledWith(expect.objectContaining({ publicConfig: null }));
  });

  it("loads straight away when the visitor already has a conversation in this tab", () => {
    sessionStorage.setItem("hay-conversation-id", "conv-1");
    mockPublicConfig({ enabled: true });
    const chunk = fakeChunk();
    boot({ ...config, loading: "interaction" }, chunk.loadChat);
    expect(chunk.loadChat).toHaveBeenCalledTimes(1);
  });

  it("lets a failed chunk download be retried by the next click", async () => {
    mockPublicConfig({ enabled: true });
    const chunk = fakeChunk();
    chunk.loadChat.mockRejectedValueOnce(new Error("chunk 404"));
    const loader = boot({ ...config, loading: "interaction" }, chunk.loadChat);

    button()!.click();
    expect(await loader.chatReady()).toBeNull();
    button()!.click();
    await loader.chatReady();
    expect(chunk.mountChat).toHaveBeenCalledTimes(1);
  });

  describe("teaser message", () => {
    const teaser = () => document.querySelector<HTMLElement>(".hay-chat-teaser");
    const teaserMessage = () =>
      document.querySelector<HTMLButtonElement>(".hay-chat-teaser__message");

    it("shows the message from the settings once they arrive", async () => {
      mockPublicConfig({ enabled: true, teaserMessage: "Need a hand?" });
      boot(config, fakeChunk().loadChat);

      expect(teaser()).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      expect(teaserMessage()!.textContent).toBe("Need a hand?");
    });

    it("shows the page's own message at once, over the one from the settings", async () => {
      mockPublicConfig({ enabled: true, teaserMessage: "From the dashboard" });
      boot({ ...config, teaserMessage: "From the page" }, fakeChunk().loadChat);

      expect(teaserMessage()!.textContent).toBe("From the page");
      await vi.advanceTimersByTimeAsync(0);
      expect(teaserMessage()!.textContent).toBe("From the page");
    });

    it("an empty message on the page shows none, whatever the settings say", async () => {
      mockPublicConfig({ enabled: true, teaserMessage: "From the dashboard" });
      boot({ ...config, teaserMessage: "" }, fakeChunk().loadChat);

      await vi.advanceTimersByTimeAsync(0);
      expect(teaser()).toBeNull();
    });

    it("renders the message as text, never as HTML", () => {
      mockPublicConfig({ enabled: true });
      boot({ ...config, teaserMessage: "<img src=x onerror=alert(1)>" }, fakeChunk().loadChat);

      expect(teaser()!.querySelector("img")).toBeNull();
      expect(teaserMessage()!.textContent).toBe("<img src=x onerror=alert(1)>");
    });

    it("clicking the message opens the chat and removes the teaser", async () => {
      mockPublicConfig({ enabled: true });
      const chunk = fakeChunk();
      const loader = boot({ ...config, teaserMessage: "Need a hand?" }, chunk.loadChat);

      teaserMessage()!.click();
      expect(teaser()).toBeNull();
      await loader.chatReady();
      expect(chunk.mountChat).toHaveBeenCalledWith(expect.objectContaining({ open: true }));
    });

    it("dismissing removes it for good without opening the chat", async () => {
      mockPublicConfig({ enabled: true, teaserMessage: "Need a hand?" });
      const chunk = fakeChunk();
      boot({ ...config, loading: "eager" }, chunk.loadChat);
      await vi.advanceTimersByTimeAsync(0);

      const dismiss = document.querySelector<HTMLButtonElement>(".hay-chat-teaser__dismiss")!;
      expect(dismiss.getAttribute("aria-label")).toBe("Dismiss message");
      dismiss.click();

      expect(teaser()).toBeNull();
      expect(chunk.mountChat).not.toHaveBeenCalledWith(expect.objectContaining({ open: true }));
    });

    it("goes away when the chat opens", async () => {
      mockPublicConfig({ enabled: true });
      const chunk = fakeChunk();
      const loader = boot({ ...config, teaserMessage: "Need a hand?" }, chunk.loadChat);
      await vi.advanceTimersByTimeAsync(3000);
      await loader.chatReady();

      chunk.mountChat.mock.calls[0][0].launcher.setOpen(true);
      expect(teaser()).toBeNull();
    });

    it("HayChat.setTeaserMessage shows, replaces and removes the message", async () => {
      mockPublicConfig({ enabled: true, teaserMessage: "From the dashboard" });
      boot(config, fakeChunk().loadChat);

      window.HayChat!.setTeaserMessage!("Still deciding?");
      await vi.advanceTimersByTimeAsync(0); // the settings arrive and do not replace it
      expect(teaserMessage()!.textContent).toBe("Still deciding?");

      window.HayChat!.setTeaserMessage!("10% off today");
      expect(document.querySelectorAll(".hay-chat-teaser")).toHaveLength(1);
      expect(teaserMessage()!.textContent).toBe("10% off today");

      window.HayChat!.setTeaserMessage!("");
      expect(teaser()).toBeNull();
    });

    it("HayChat.setTeaserMessage shows again after a dismissal, but not over an open chat", async () => {
      mockPublicConfig({ enabled: true });
      const chunk = fakeChunk();
      const loader = boot({ ...config, teaserMessage: "Need a hand?" }, chunk.loadChat);

      document.querySelector<HTMLButtonElement>(".hay-chat-teaser__dismiss")!.click();
      window.HayChat!.setTeaserMessage!("Still deciding?");
      expect(teaserMessage()!.textContent).toBe("Still deciding?");

      await vi.advanceTimersByTimeAsync(3000);
      await loader.chatReady();
      chunk.mountChat.mock.calls[0][0].launcher.setOpen(true);
      window.HayChat!.setTeaserMessage!("Anyone there?");
      expect(teaser()).toBeNull();
    });

    it("is not shown to a visitor who already has a conversation in this tab", async () => {
      sessionStorage.setItem("hay-conversation-id", "conv-1");
      mockPublicConfig({ enabled: true, teaserMessage: "From the dashboard" });
      boot({ ...config, teaserMessage: "From the page" }, fakeChunk().loadChat);

      await vi.advanceTimersByTimeAsync(0);
      expect(teaser()).toBeNull();
    });
  });

  describe("brand colour and theme", () => {
    const root = () => document.getElementById("hay-webchat-root")!;
    const token = (name: string) => root().style.getPropertyValue(name);

    it("waits for the settings' colour before showing the button, then applies it", async () => {
      mockPublicConfig({ enabled: true, brandColor: "#3b82f6", themeMode: "dark" });
      boot(config, fakeChunk().loadChat);

      expect(root().hasAttribute("data-pending")).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(root().hasAttribute("data-pending")).toBe(false);
      // The button keeps the exact colour; the header gets the readable one.
      expect(token("--hay-launcher")).toBe("#3b82f6");
      expect(token("--hay-brand")).not.toBe("#3b82f6");
      expect(root().getAttribute("data-theme-mode")).toBe("dark");
    });

    it("shows the button anyway when the settings are slow", async () => {
      globalThis.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof fetch;
      boot(config, fakeChunk().loadChat);
      await vi.advanceTimersByTimeAsync(2000);
      expect(root().hasAttribute("data-pending")).toBe(false);
      expect(token("--hay-launcher")).toBe("#001df5");
    });

    it("the page's colour and theme win and paint at once", async () => {
      mockPublicConfig({ enabled: true, brandColor: "#3b82f6", themeMode: "dark" });
      boot({ ...config, brandColor: "#f59e0b", themeMode: "system" }, fakeChunk().loadChat);

      expect(root().hasAttribute("data-pending")).toBe(false);
      expect(token("--hay-launcher")).toBe("#f59e0b");
      await vi.advanceTimersByTimeAsync(0);
      expect(token("--hay-launcher")).toBe("#f59e0b");
      expect(token("--hay-on-brand")).toBe("#111827");
      expect(root().getAttribute("data-theme-mode")).toBe("system");
    });

    it("interaction: paints at once in the default colour, light", () => {
      mockPublicConfig({ enabled: true });
      boot({ ...config, loading: "interaction" }, fakeChunk().loadChat);
      expect(root().hasAttribute("data-pending")).toBe(false);
      expect(token("--hay-launcher")).toBe("#001df5");
      expect(root().getAttribute("data-theme-mode")).toBe("light");
    });
  });

  it("labels the button in the visitor's language", () => {
    mockPublicConfig({ enabled: true });
    boot({ ...config, locale: "pt-BR", loading: "interaction" }, fakeChunk().loadChat);
    expect(button()!.getAttribute("aria-label")).toBe("Abrir chat");
  });

  it("lays the widget out right to left for Arabic, on its own root only", () => {
    mockPublicConfig({ enabled: true });
    boot({ ...config, locale: "ar-EG", loading: "interaction" }, fakeChunk().loadChat);
    const root = document.getElementById("hay-webchat-root")!;
    expect(root.getAttribute("dir")).toBe("rtl");
    expect(root.getAttribute("lang")).toBe("ar-sa");
    expect(button()!.getAttribute("aria-label")).toBe("فتح المحادثة");
    expect(document.documentElement.hasAttribute("dir")).toBe(false);
  });

  it("lays the widget out right to left for Hebrew, with Hebrew labels", () => {
    mockPublicConfig({ enabled: true });
    boot({ ...config, locale: "he-IL", loading: "interaction" }, fakeChunk().loadChat);
    const root = document.getElementById("hay-webchat-root")!;
    expect(root.getAttribute("dir")).toBe("rtl");
    expect(root.getAttribute("lang")).toBe("he-il");
    expect(button()!.getAttribute("aria-label")).toBe("פתיחת הצ'אט");
    expect(document.documentElement.hasAttribute("dir")).toBe(false);
  });

  it("stays left to right for English, even on a right-to-left page", () => {
    mockPublicConfig({ enabled: true });
    document.documentElement.dir = "rtl";
    boot({ ...config, locale: "en-US", loading: "interaction" }, fakeChunk().loadChat);
    expect(document.getElementById("hay-webchat-root")!.getAttribute("dir")).toBe("ltr");
    document.documentElement.removeAttribute("dir");
  });

  it("records host API calls made before the chat loaded and hands them to it in order", async () => {
    mockPublicConfig({ enabled: true });
    const chunk = fakeChunk();
    const loader = boot({ ...config, loading: "interaction" }, chunk.loadChat);

    window.HayChat!.addContext!("cart", { items: 2 });
    window.HayChat!.grantConsent!();
    window.HayChat!.addPrivateContext!({ bearerToken: "token-before" });
    const customer = {
      customerExternalId: "ana@shop.com",
      customerExternalIdExpiresAt: 1800003600,
      customerExternalIdSignature: "ab".repeat(32),
    };
    window.HayChat!.setCustomer!(customer);

    button()!.click();
    await loader.chatReady();
    // Not in the recorded calls: the chat gets the live object, so a later refresh reaches it.
    const { privateContext } = chunk.mountChat.mock.calls[0][0];
    expect(privateContext).toEqual({ bearerToken: "token-before" });
    window.HayChat!.addPrivateContext!({ bearerToken: "token-after" });
    expect(privateContext).toEqual({ bearerToken: "token-after" });
    expect(chunk.mountChat.mock.calls[0][0].hostCalls).toEqual([
      { name: "addContext", args: ["cart", { items: 2 }] },
      { name: "grantConsent", args: [] },
      { name: "setCustomer", args: [customer] },
    ]);
  });

  it("revokeConsent before the chat loaded wipes stored Hay.chat data right away", () => {
    mockPublicConfig({ enabled: true });
    localStorage.setItem("hay-customer-id", "anon_1");
    localStorage.setItem("host-key", "keep");
    boot({ ...config, loading: "interaction" }, fakeChunk().loadChat);

    window.HayChat!.revokeConsent!();
    expect(localStorage.getItem("hay-customer-id")).toBeNull();
    expect(localStorage.getItem("host-key")).toBe("keep");
  });

  it("writes nothing to storage while loading", async () => {
    mockPublicConfig({ enabled: true });
    const loader = boot({ ...config, loading: "eager" }, fakeChunk().loadChat);
    await loader.chatReady();
    expect(sessionStorage.length).toBe(0);
    expect(localStorage.length).toBe(0);
  });

  it("puts the button in the settings' corner when the page sets none", async () => {
    mockPublicConfig({ enabled: true, position: "left" });
    boot({ ...config, loading: "eager" }, fakeChunk().loadChat);
    await vi.advanceTimersByTimeAsync(0);
    expect(button()?.classList.contains("hay-chat-button--left")).toBe(true);
  });

  it("keeps the page's own corner over the settings'", async () => {
    mockPublicConfig({ enabled: true, position: "left" });
    boot({ ...config, position: "right", loading: "eager" }, fakeChunk().loadChat);
    await vi.advanceTimersByTimeAsync(0);
    expect(button()?.classList.contains("hay-chat-button--left")).toBe(false);
  });

  it("preview (C4): opens at once on the given config, fetching and storing nothing", async () => {
    const fetchMock = mockPublicConfig({ enabled: true });
    const chunk = fakeChunk();
    const preview = { state: "home", device: "mobile" } as const;
    const loader = boot({ ...config, brandColor: "#14532d", preview }, chunk.loadChat);

    expect(chunk.loadChat).toHaveBeenCalledTimes(1);
    await loader.chatReady();
    expect(chunk.mountChat).toHaveBeenCalledWith(
      expect.objectContaining({ open: true, publicConfig: null, hostCalls: [] }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(window.HayChat?.grantConsent).toBeUndefined();
    expect(document.getElementById("hay-webchat-root")?.hasAttribute("data-preview")).toBe(true);
    expect(sessionStorage.length).toBe(0);
    expect(localStorage.length).toBe(0);
  });

  it("preview: tells the dashboard once the chat has painted", async () => {
    const postMessage = vi.fn();
    const parent = vi.spyOn(window, "parent", "get").mockReturnValue({ postMessage } as never);
    const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation((step) => {
      step(0);
      return 0;
    });
    const chunk = fakeChunk();
    const loader = boot(
      { ...config, preview: { state: "home", device: "desktop" } },
      chunk.loadChat,
    );
    expect(postMessage).not.toHaveBeenCalled();
    await loader.chatReady();
    await Promise.resolve();
    expect(postMessage).toHaveBeenCalledWith({ type: "hay-webchat:preview-ready" }, "*");
    parent.mockRestore();
    frames.mockRestore();
  });

  it("preview, closed: shows the button and the teaser, chat not open", async () => {
    const chunk = fakeChunk();
    const preview = { state: "closed", device: "desktop" } as const;
    const loader = boot({ ...config, teaserMessage: "Need a hand?", preview }, chunk.loadChat);
    await loader.chatReady();
    expect(chunk.mountChat).toHaveBeenCalledWith(expect.objectContaining({ open: false }));
    expect(document.querySelector(".hay-chat-teaser")?.textContent).toContain("Need a hand?");
  });

  describe("button icon", () => {
    const openIcon = () => button()!.querySelector(".hay-chat-button__icon-open");

    it("is the outlined chat bubble by default", () => {
      boot({ ...config, loading: "interaction" }, fakeChunk().loadChat);
      expect(openIcon()?.getAttribute("fill")).toBe("none");
    });

    it("takes the preset and style from the settings", async () => {
      mockPublicConfig({ enabled: true, launcherIcon: "sparkle", launcherIconStyle: "filled" });
      boot({ ...config, loading: "eager" }, fakeChunk().loadChat);
      await vi.advanceTimersByTimeAsync(0);
      expect(openIcon()?.getAttribute("fill")).toBe("currentColor");
      expect(openIcon()?.innerHTML).toContain("M12 2.5");
    });

    it("shows the merchant's image as an img, relative to the API", async () => {
      mockPublicConfig({
        enabled: true,
        launcherIcon: "custom",
        launcherIconUrl: "/uploads/i.png",
      });
      boot({ ...config, loading: "eager" }, fakeChunk().loadChat);
      await vi.advanceTimersByTimeAsync(0);
      expect(openIcon()?.tagName).toBe("IMG");
      expect(openIcon()?.getAttribute("src")).toBe("https://api.example.test/uploads/i.png");
    });

    it("ignores an icon URL that isn't http(s), showing the chat bubble", async () => {
      mockPublicConfig({
        enabled: true,
        launcherIcon: "custom",
        launcherIconUrl: "javascript:alert(1)",
      });
      boot({ ...config, loading: "eager" }, fakeChunk().loadChat);
      await vi.advanceTimersByTimeAsync(0);
      expect(openIcon()?.tagName.toLowerCase()).toBe("svg");
    });

    it("the page's own icon wins over the settings'", async () => {
      mockPublicConfig({ enabled: true, launcherIcon: "sparkle" });
      boot({ ...config, launcherIcon: "robot", loading: "eager" }, fakeChunk().loadChat);
      await vi.advanceTimersByTimeAsync(0);
      expect(openIcon()?.innerHTML).toContain("rect");
    });

    it("marks a light brand colour so a custom image is drawn dark", () => {
      boot({ ...config, brandColor: "#fde047", loading: "interaction" }, fakeChunk().loadChat);
      const root = document.getElementById("hay-webchat-root")!;
      expect(root.hasAttribute("data-launcher-dark-icon")).toBe(true);
    });
  });

  describe("embedded (a mobile app's WebView)", () => {
    /** A chunk whose chat reports open/closed the way Widget.vue does. */
    function embeddedChunk() {
      let options: ChatMountOptions | null = null;
      let open = false;
      const toggle = vi.fn(() => {
        open = !open;
        options?.launcher.setOpen(open);
      });
      const mountChat = vi.fn(async (mountOptions: ChatMountOptions) => {
        options = mountOptions;
        if (mountOptions.open) toggle();
        return { toggle };
      });
      const loadChat = vi.fn(async (): Promise<ChatModule> => ({ mountChat }));
      return { loadChat, mountChat, bridge: () => options!.launcher };
    }

    it("loads and opens the chat straight away, with no button to press", async () => {
      mockPublicConfig({ enabled: true });
      const chunk = embeddedChunk();
      const onReady = vi.fn();

      const loader = boot({ ...config, embedded: { onReady } }, chunk.loadChat);
      await loader.chatReady();

      expect(chunk.mountChat).toHaveBeenCalledWith(expect.objectContaining({ open: true }));
      expect(onReady).toHaveBeenCalledTimes(1);
      const root = document.getElementById("hay-webchat-root")!;
      expect(root.hasAttribute("data-embedded")).toBe(true);
    });

    it("tells the app about a close and the unread count, and reopens on open()", async () => {
      mockPublicConfig({ enabled: true });
      const chunk = embeddedChunk();
      const onClose = vi.fn();
      const onUnread = vi.fn();

      const loader = boot({ ...config, embedded: { onClose, onUnread } }, chunk.loadChat);
      await loader.chatReady();
      expect(onClose).not.toHaveBeenCalled();

      chunk.bridge().setOpen(false); // the visitor pressed the chat's close button
      expect(onClose).toHaveBeenCalledTimes(1);
      chunk.bridge().setUnread(2);
      expect(onUnread).toHaveBeenLastCalledWith(2);

      window.HayChat?.open?.();
      window.HayChat?.open?.(); // already open: nothing more happens
      window.HayChat?.close?.();
      expect(onClose).toHaveBeenCalledTimes(2);
    });

    it("mounts closed when the app asked for that before the chat loaded", async () => {
      mockPublicConfig({ enabled: true });
      const chunk = embeddedChunk();

      const loader = boot({ ...config, embedded: {} }, chunk.loadChat);
      window.HayChat?.close?.();
      await loader.chatReady();

      expect(chunk.mountChat).toHaveBeenCalledWith(expect.objectContaining({ open: false }));
    });

    it("starts closed when the app says so", async () => {
      mockPublicConfig({ enabled: true });
      const chunk = embeddedChunk();

      await boot({ ...config, embedded: { startClosed: true } }, chunk.loadChat).chatReady();

      expect(chunk.mountChat).toHaveBeenCalledWith(expect.objectContaining({ open: false }));
    });

    it("shows nothing when the widget is turned off", async () => {
      mockPublicConfig({ enabled: false });
      const chunk = embeddedChunk();

      const loader = boot({ ...config, embedded: {} }, chunk.loadChat);

      expect(await loader.chatReady()).toBeNull();
      expect(chunk.mountChat).not.toHaveBeenCalled();
      expect(document.getElementById("hay-webchat-root")).toBeNull();
    });
  });
});
