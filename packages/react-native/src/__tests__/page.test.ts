import { describe, expect, it } from "vitest";
import {
  chatPageHtml,
  conversationStartedDoneScript,
  customerIdentityScript,
  opensOutsideChat,
  parseChatPageMessage,
  privateContextScript,
  scriptJson,
  showChatScript,
  staysInChat,
} from "../page";

const options = { organizationId: "org-1", baseUrl: "https://api.example.test/" };

describe("chatPageHtml", () => {
  it("loads widget.js from the API and turns embedded mode on", () => {
    const html = chatPageHtml(options);
    expect(html).toContain('<script src="https://api.example.test/v1/webchat/widget.js" async>');
    expect(html).toContain('"baseUrl":"https://api.example.test"');
    expect(html).toContain("config.embedded = {");
    expect(html).toContain("startClosed: false");
  });

  it("carries the customer, context and start state into the config", () => {
    const html = chatPageHtml({
      ...options,
      customerExternalId: "user-7",
      customerExternalIdExpiresAt: 1800003600,
      customerExternalIdSignature: "abc123",
      context: { plan: "pro" },
      startClosed: true,
    });
    expect(html).toContain('"customerExternalId":"user-7"');
    expect(html).toContain('"customerExternalIdExpiresAt":1800003600');
    expect(html).toContain('"customerExternalIdSignature":"abc123"');
    expect(html).toContain('"context":{"plan":"pro"}');
    expect(html).toContain("startClosed: true");
  });

  it("keeps a value from closing the script tag", () => {
    const html = chatPageHtml({ ...options, context: { note: "</script><script>alert(1)" } });
    expect(html).not.toContain("</script><script>alert(1)");
    expect(html.split("</script>")).toHaveLength(3);
  });

  it("keeps a base URL from breaking out of the script's src", () => {
    const html = chatPageHtml({ ...options, baseUrl: 'https://x.test"><img src=x>' });
    expect(html).not.toContain('"><img');
  });

  it("produces a config script that runs and reports to the app", async () => {
    const html = chatPageHtml({ ...options, waitForConversationStarted: true });
    const start = html.indexOf("<script>") + "<script>".length;
    const script = html.slice(start, html.indexOf("</script>", start));
    const posted: string[] = [];
    const window: Record<string, any> = {
      ReactNativeWebView: { postMessage: (data: string) => posted.push(data) },
      addEventListener: () => {},
    };
    new Function("window", script)(window);

    const config = window.HayChat.config;
    config.embedded.onUnread(3);
    expect(parseChatPageMessage(posted[0])).toEqual({ type: "unread", count: 3 });

    // The first message waits until the app says its callback has finished.
    let released = false;
    const waiting = config.onConversationStarted({ id: "c-1" }).then(() => (released = true));
    expect(parseChatPageMessage(posted[1])).toEqual({ type: "conversationStarted", id: "c-1" });
    await Promise.resolve();
    expect(released).toBe(false);
    new Function("window", conversationStartedDoneScript("c-1"))(window);
    await waiting;
    expect(released).toBe(true);
  });
});

describe("base URL", () => {
  it("drops any number of trailing slashes", () => {
    expect(chatPageHtml({ ...options, baseUrl: "https://api.example.test///" })).toContain(
      '"baseUrl":"https://api.example.test"',
    );
  });
});

describe("scriptJson", () => {
  it("escapes what would end a script or a line", () => {
    expect(scriptJson("<\u2028\u2029")).toBe('"\\u003c\\u2028\\u2029"');
  });
});

describe("parseChatPageMessage", () => {
  it("ignores anything that is not from the chat page", () => {
    expect(parseChatPageMessage("not json")).toBeNull();
    expect(parseChatPageMessage('{"type":"close"}')).toBeNull();
    expect(parseChatPageMessage('{"source":"hay-chat","type":"unread"}')).toBeNull();
    expect(parseChatPageMessage('{"source":"hay-chat","type":"close"}')).toEqual({ type: "close" });
  });
});

describe("staysInChat", () => {
  const page = { origin: "https://shop.example.com", baseUrl: "https://api.example.test" };

  it("keeps the chat page, frames and Hay's own pages in the WebView", () => {
    expect(staysInChat({ url: "https://shop.example.com/" }, page)).toBe(true);
    expect(staysInChat({ url: "about:blank" }, page)).toBe(true);
    expect(staysInChat({ url: "https://challenges.example/x", isTopFrame: false }, page)).toBe(
      true,
    );
    expect(staysInChat({ url: "https://api.example.test/v1/webchat/challenge?x" }, page)).toBe(
      true,
    );
  });

  it("sends tapped links to the device's browser", () => {
    expect(staysInChat({ url: "https://shop.example.com/products/1" }, page)).toBe(false);
    expect(staysInChat({ url: "https://elsewhere.example/" }, page)).toBe(false);
    expect(staysInChat({ url: "https://api.example.test.evil.example/" }, page)).toBe(false);
  });
});

describe("showChatScript", () => {
  it("calls open or close when the chat has them, and nothing before that", () => {
    const calls: string[] = [];
    const window = {
      HayChat: { open: () => calls.push("open"), close: () => calls.push("close") },
    };
    new Function("window", showChatScript(true))(window);
    new Function("window", showChatScript(false))(window);
    new Function("window", showChatScript(true))({});
    expect(calls).toEqual(["open", "close"]);
  });
});

describe("opensOutsideChat", () => {
  it("hands web, mail and phone links to the device", () => {
    for (const url of [
      "https://shop.example/a",
      "HTTP://shop.example",
      "mailto:a@b.co",
      "tel:+3511",
    ]) {
      expect(opensOutsideChat(url)).toBe(true);
    }
  });

  it("drops every other scheme", () => {
    for (const url of [
      "intent://x#Intent;end",
      "myapp://pay",
      "javascript:alert(1)",
      "file:///etc",
    ]) {
      expect(opensOutsideChat(url)).toBe(false);
    }
  });
});

describe("private context", () => {
  const TOKEN = 'zq</script>"\\\u2028-123456';

  /** Run the page's inline script against a fake window. */
  function loadPage() {
    const html = chatPageHtml(options);
    const start = html.indexOf("<script>") + "<script>".length;
    const inline = html.slice(start, html.indexOf("</script>", start));
    const listeners: Record<string, () => void> = {};
    const win: Record<string, any> = {
      ReactNativeWebView: { postMessage: () => {} },
      addEventListener: (name: string, fn: () => void) => (listeners[name] = fn),
    };
    new Function("window", inline)(win);
    return { html, win, listeners };
  }

  it("keeps values sent before widget.js is up and hands them over, merged, once it is", () => {
    const { win, listeners } = loadPage();
    const added: Array<Record<string, string>> = [];
    new Function("window", privateContextScript({ bearerToken: "old", other: "o" })!)(win);
    new Function("window", privateContextScript({ bearerToken: TOKEN })!)(win);
    win.HayChat.addPrivateContext = (values: Record<string, string>) => added.push(values);
    listeners.load();
    expect(added).toEqual([{ bearerToken: TOKEN, other: "o" }]);
  });

  it("goes straight to the chat once widget.js is up", () => {
    const { win } = loadPage();
    const added: Array<Record<string, string>> = [];
    win.HayChat.addPrivateContext = (values: Record<string, string>) => added.push(values);
    new Function("window", privateContextScript({ bearerToken: "fresh" })!)(win);
    expect(added).toEqual([{ bearerToken: "fresh" }]);
  });

  it("escapes the values so they cannot break out of the script", () => {
    const script = privateContextScript({ bearerToken: TOKEN })!;
    expect(script).not.toContain("</script>");
    expect(script).not.toContain("\u2028");
    const { win } = loadPage();
    const added: Array<Record<string, string>> = [];
    win.HayChat.addPrivateContext = (values: Record<string, string>) => added.push(values);
    new Function("window", script)(win);
    expect(added[0].bearerToken).toBe(TOKEN);
  });

  it("sends only non-empty string values, and nothing when there are none", () => {
    expect(privateContextScript(undefined)).toBeNull();
    expect(privateContextScript({ n: 5, empty: "" } as never)).toBeNull();
    expect(privateContextScript({ n: 5, ok: "v" } as never)).toContain('{"ok":"v"}');
  });
});

describe("customer identity", () => {
  const fresh = { externalId: "user-7", expiresAt: 1800007200, signature: "fresh" };
  const identity = {
    customerExternalId: "user-7",
    customerExternalIdExpiresAt: 1800007200,
    customerExternalIdSignature: "fresh",
  };

  function loadPage() {
    const html = chatPageHtml({
      ...options,
      customerExternalId: "user-7",
      customerExternalIdExpiresAt: 1800003600,
      customerExternalIdSignature: "old",
    });
    const start = html.indexOf("<script>") + "<script>".length;
    const win: Record<string, any> = {
      ReactNativeWebView: { postMessage: () => {} },
      addEventListener: () => {},
    };
    new Function("window", html.slice(start, html.indexOf("</script>", start)))(win);
    return win;
  }

  it("a fresh signature sent before widget.js is up replaces the one in the config", () => {
    const win = loadPage();
    new Function("window", customerIdentityScript(fresh)!)(win);
    expect(win.HayChat.config).toMatchObject(identity);
  });

  it("goes to the running chat once widget.js is up", () => {
    const win = loadPage();
    const set: unknown[] = [];
    win.HayChat.setCustomer = (value: unknown) => set.push(value);
    new Function("window", customerIdentityScript(fresh)!)(win);
    expect(set).toEqual([identity]);
    expect(win.HayChat.config.customerExternalIdSignature).toBe("old");
  });

  it("sends nothing without a signed customer", () => {
    expect(customerIdentityScript(undefined)).toBeNull();
    expect(customerIdentityScript({ externalId: "user-7" })).toBeNull();
  });
});
