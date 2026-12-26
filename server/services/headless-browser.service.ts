import puppeteer, { type Browser, type BrowserContext } from "puppeteer-core";
import {
  install,
  Browser as PuppeteerBrowser,
  resolveBuildId,
  detectBrowserPlatform,
} from "@puppeteer/browsers";
import { createLogger } from "@server/lib/logger";
import { validateUrlForSSRF } from "@server/utils/ssrf";
import { stripHiddenHtml } from "@server/utils/strip-hidden-html";
import { config } from "@server/config/env";
import {
  BrowserEgressProxy,
  PROXY_CHECK_BODY,
  PROXY_CHECK_URL,
} from "@server/browser-egress/proxy";
import { lookup } from "dns/promises";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";

const logger = createLogger("headless-browser");

const SYSTEM_CHROME_PATHS = [
  // Linux
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  // macOS
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  // Windows (common paths)
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

// A browser started elsewhere (CHROME_REMOTE_URL) needs the same flags where it
// is started: scripts/browser-entrypoint.sh, kept in step by a test.
export const BROWSER_LAUNCH_ARGS = [
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-default-apps",
  "--disable-sync",
  "--disable-translate",
  "--metrics-recording-only",
  "--no-first-run",
  // UDP has no way through the proxy: no WebRTC sockets, no QUIC.
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-quic",
];

/**
 * Flags that leave the egress proxy as Chromium's only route: every scheme goes
 * to it, loopback included (Chromium bypasses a proxy for loopback unless told
 * otherwise), and Chromium resolves no name but the proxy's own address.
 */
export function browserProxyArgs(proxyHostPort: string): string[] {
  return [
    `--proxy-server=http://${proxyHostPort}`,
    "--proxy-bypass-list=<-loopback>",
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
  ];
}

const NOT_PROXIED_MESSAGE =
  "The browser is not sending its traffic through Hay's browser egress proxy, so this page was not rendered.";

/** Largest rendered DOM that is read back (same figure as the scraper's page cap). */
const MAX_RENDERED_HTML_CHARS = 10 * 1024 * 1024;

const SKIPPED_RESOURCE_TYPES = new Set(["image", "font", "media"]);

/**
 * Decide whether the rendered page may make a request: only https to public
 * addresses, plus inline `data:` / `blob:` content. The egress proxy is what
 * binds each connection to a checked address; this check comes first so most
 * refusals never leave the browser.
 */
export async function allowRequest(url: string, resourceType: string): Promise<boolean> {
  if (SKIPPED_RESOURCE_TYPES.has(resourceType)) return false;
  const protocol = url.slice(0, url.indexOf(":") + 1).toLowerCase();
  if (protocol === "data:" || protocol === "blob:") return true;
  if (protocol !== "https:") return false;
  try {
    await validateUrlForSSRF(url);
    return true;
  } catch {
    logger.debug({ url }, "Blocked headless browser request");
    return false;
  }
}

function assertRenderedSize(length: number): void {
  if (length > MAX_RENDERED_HTML_CHARS) {
    throw new Error("Rendered page is too large");
  }
}

/** The WebSocket address of the DevTools endpoint behind a unix socket. */
function devtoolsSocketEndpoint(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = http.get({ socketPath, path: "/json/version", timeout: 5000 }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () => {
        try {
          const { webSocketDebuggerUrl } = JSON.parse(body) as { webSocketDebuggerUrl: string };
          resolve(`ws+unix:${socketPath}:${new URL(webSocketDebuggerUrl).pathname}`);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("DevTools endpoint timed out")));
    request.on("error", reject);
  });
}

/** Runs in every frame before page scripts: removes network APIs interception cannot see. */
const DISABLE_UNINTERCEPTED_NETWORK_APIS = `(() => {
  for (const name of ["WebSocket", "WebTransport", "RTCPeerConnection", "webkitRTCPeerConnection", "Worker", "SharedWorker"]) {
    try { Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false }); } catch {}
  }
  try { Object.defineProperty(Navigator.prototype, "serviceWorker", { value: undefined, configurable: false }); } catch {}
})();`;

export class HeadlessBrowserService {
  private browser: Browser | null = null;
  private starting: Promise<Browser> | null = null;
  private localProxy: http.Server | null = null;
  private resolvedExecutablePath: string | null = null;
  private activePages = 0;
  private waitQueue: Array<() => void> = [];

  private get maxConcurrent(): number {
    return config.scraper.puppeteerMaxConcurrent;
  }

  private get timeout(): number {
    return config.scraper.puppeteerTimeout;
  }

  /**
   * Resolve the Chrome/Chromium executable path.
   * Priority: env var → system Chrome → cached download → fresh download.
   */
  async resolveExecutablePath(): Promise<string> {
    if (this.resolvedExecutablePath) {
      return this.resolvedExecutablePath;
    }

    // 1. Check env var override
    if (config.scraper.chromeExecutablePath) {
      if (fs.existsSync(config.scraper.chromeExecutablePath)) {
        logger.info(
          { path: config.scraper.chromeExecutablePath },
          "Using Chrome from CHROME_EXECUTABLE_PATH",
        );
        this.resolvedExecutablePath = config.scraper.chromeExecutablePath;
        return this.resolvedExecutablePath;
      }
      logger.warn(
        { path: config.scraper.chromeExecutablePath },
        "CHROME_EXECUTABLE_PATH set but file not found, falling back to auto-detection",
      );
    }

    // 2. Check system Chrome installations
    for (const chromePath of SYSTEM_CHROME_PATHS) {
      if (fs.existsSync(chromePath)) {
        logger.info({ path: chromePath }, "Found system Chrome");
        this.resolvedExecutablePath = chromePath;
        return this.resolvedExecutablePath;
      }
    }

    // 3. Download Chromium using @puppeteer/browsers
    logger.info("No system Chrome found, downloading Chromium...");
    const cacheDir = path.resolve(process.cwd(), ".cache", "puppeteer");

    const platform = detectBrowserPlatform()!;
    const buildId = await resolveBuildId(PuppeteerBrowser.CHROMIUM, platform, "stable");
    const installed = await install({
      browser: PuppeteerBrowser.CHROMIUM,
      buildId,
      cacheDir,
    });

    logger.info({ path: installed.executablePath }, "Chromium downloaded successfully");
    this.resolvedExecutablePath = installed.executablePath;
    return this.resolvedExecutablePath;
  }

  /**
   * Get or launch the singleton browser instance. Concurrent renders share one
   * start, so only one browser is ever launched and checked.
   */
  private getBrowser(): Promise<Browser> {
    if (this.browser?.connected) {
      return Promise.resolve(this.browser);
    }
    this.starting ??= this.startBrowser().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startBrowser(): Promise<Browser> {
    const browser = config.scraper.chromeRemoteUrl
      ? await this.connectRemoteBrowser(config.scraper.chromeRemoteUrl)
      : await this.launchLocalBrowser();
    try {
      await this.assertProxied(browser);
    } catch (err) {
      logger.error({ err }, NOT_PROXIED_MESSAGE);
      await this.release(browser);
      throw new Error(NOT_PROXIED_MESSAGE);
    }

    // Clean up on unexpected disconnect
    browser.on("disconnected", () => {
      logger.warn("Browser disconnected unexpectedly");
      this.browser = null;
    });

    this.browser = browser;
    logger.info("Headless browser ready");
    return browser;
  }

  private async launchLocalBrowser(): Promise<Browser> {
    const disableSandbox = config.scraper.chromeDisableSandbox;
    if (disableSandbox) {
      logger.warn("Launching Chromium without its sandbox; set CHROME_REMOTE_URL to isolate it");
    }
    const args = [...BROWSER_LAUNCH_ARGS, ...browserProxyArgs(await this.startLocalProxy())];
    return puppeteer.launch({
      executablePath: await this.resolveExecutablePath(),
      headless: true,
      args: disableSandbox ? ["--no-sandbox", ...args] : args,
      // Puppeteer turns the popup blocker off; popups would escape request interception.
      ignoreDefaultArgs: ["--disable-popup-blocking"],
    });
  }

  /** The egress proxy for a locally launched browser: in this process, on loopback. */
  private async startLocalProxy(): Promise<string> {
    if (!this.localProxy?.listening) {
      const server = new BrowserEgressProxy({
        onDecision: ({ allowed, ...target }) => {
          if (!allowed) logger.warn(target, "Browser egress proxy refused a connection");
        },
      }).createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      // Never the reason the process stays up.
      server.unref();
      this.localProxy = server;
    }
    return `127.0.0.1:${(this.localProxy.address() as AddressInfo).port}`;
  }

  /**
   * Load the proxy's check page. Its marker comes back only when the browser
   * sends even loopback requests to Hay's egress proxy; a browser that connects
   * by itself gets something else, and nothing is rendered in it.
   */
  private async assertProxied(browser: Browser): Promise<void> {
    const context = await browser.createBrowserContext();
    try {
      const page = await context.newPage();
      const response = await page.goto(PROXY_CHECK_URL, { timeout: this.timeout });
      if ((await response?.text()) !== PROXY_CHECK_BODY) {
        throw new Error("The egress proxy check page did not come back");
      }
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  /** A remote browser outlives this process; only drop the connection to it. */
  private async release(browser: Browser): Promise<void> {
    const released = config.scraper.chromeRemoteUrl ? browser.disconnect() : browser.close();
    await released.catch((err) => {
      logger.warn({ err }, "Failed to close browser gracefully");
    });
  }

  /**
   * Attach to the configured browser. Never falls back to a local launch: that
   * would quietly put page rendering back inside the app container.
   */
  private async connectRemoteBrowser(remoteUrl: string): Promise<Browser> {
    try {
      if (remoteUrl.startsWith("unix:")) {
        const browserWSEndpoint = await devtoolsSocketEndpoint(remoteUrl.slice("unix:".length));
        return await puppeteer.connect({ browserWSEndpoint });
      }
      const url = new URL(remoteUrl);
      // Chromium's DevTools endpoint rejects a Host header that isn't an IP or localhost.
      const { address } = await lookup(url.hostname, { family: 4 });
      return await puppeteer.connect({ browserURL: `${url.protocol}//${address}:${url.port}` });
    } catch (err) {
      logger.error({ err }, "Remote browser is unreachable");
      throw new Error(
        "The browser service configured in CHROME_REMOTE_URL is unreachable, so this page could not be rendered.",
      );
    }
  }

  /**
   * Acquire a concurrency slot.
   * Resolves immediately if under the limit, otherwise waits.
   */
  private async acquireSlot(): Promise<void> {
    if (this.activePages < this.maxConcurrent) {
      this.activePages++;
      return;
    }

    return new Promise<void>((resolve) => {
      this.waitQueue.push(() => {
        this.activePages++;
        resolve();
      });
    });
  }

  /**
   * Release a concurrency slot and notify the next waiter.
   */
  private releaseSlot(): void {
    this.activePages--;
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }

  /**
   * Render a page using a headless browser and return the fully rendered HTML.
   * Executes JavaScript, waits for network idle, then extracts the DOM.
   */
  async renderPage(url: string): Promise<string> {
    if (new URL(url).protocol !== "https:") {
      throw new Error("Only https pages are rendered");
    }
    await validateUrlForSSRF(url);
    await this.acquireSlot();

    let context: BrowserContext | null = null;
    try {
      const browser = await this.getBrowser();
      // A context per render: closing it takes its popups and stored workers with it.
      context = await browser.createBrowserContext();
      const page = await context.newPage();

      // Service workers would fetch outside request interception.
      await page.setBypassServiceWorker(true);
      // WebSockets / WebRTC are not covered by request interception either.
      await page.evaluateOnNewDocument(DISABLE_UNINTERCEPTED_NETWORK_APIS);
      // Every request the page makes (subresources, XHR, iframes, redirect hops)
      // is SSRF-checked; images, fonts and media are skipped to speed up rendering.
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        void allowRequest(request.url(), request.resourceType()).then((allowed) =>
          (allowed ? request.continue() : request.abort("blockedbyclient")).catch(() => undefined),
        );
      });

      await page.goto(url, {
        waitUntil: "networkidle2",
        timeout: this.timeout,
      });

      // Checked in the page first so an oversized DOM is not copied over, then on
      // what arrived, which page scripts cannot misreport.
      assertRenderedSize(await page.evaluate(() => document.documentElement.outerHTML.length));
      const content = await page.content();
      assertRenderedSize(content.length);
      const html = stripHiddenHtml(content);
      logger.debug({ url, htmlLength: html.length }, "Page rendered successfully");
      return html;
    } finally {
      if (context) {
        await context.close().catch((err) => {
          logger.warn({ err }, "Failed to close browser context");
        });
      }
      this.releaseSlot();
    }
  }

  /**
   * Gracefully shut down the browser.
   */
  async shutdown(): Promise<void> {
    if (this.browser) {
      await this.release(this.browser);
      this.browser = null;
      logger.info("Headless browser shut down");
    }
    if (this.localProxy) {
      this.localProxy.close();
      this.localProxy.closeAllConnections();
      this.localProxy = null;
    }
  }
}

export const headlessBrowserService = new HeadlessBrowserService();
