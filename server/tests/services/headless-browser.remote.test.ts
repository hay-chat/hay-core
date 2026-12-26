/**
 * With CHROME_REMOTE_URL set the service attaches to that browser and never
 * launches one locally, even when the remote one is down. Either way it renders
 * only in a browser that sends its traffic through the egress proxy.
 */
import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock("@server/utils/ssrf", () => ({ validateUrlForSSRF: jest.fn() }));
jest.mock("@puppeteer/browsers", () => ({}));
const scraper = {
  chromeRemoteUrl: "http://browser:9223",
  chromeDisableSandbox: false,
  puppeteerMaxConcurrent: 2,
  puppeteerTimeout: 1000,
};
jest.mock("@server/config/env", () => ({
  config: { scraper: { chromeExecutablePath: "/usr/bin/chromium", ...scraper } },
}));
jest.mock("dns/promises", () => ({ lookup: async () => ({ address: "172.20.0.5", family: 4 }) }));

const connect = jest.fn<(options: unknown) => Promise<unknown>>();
const launch = jest.fn<(options: unknown) => Promise<unknown>>();
jest.mock("puppeteer-core", () => ({ __esModule: true, default: { connect, launch } }));

import {
  BROWSER_LAUNCH_ARGS,
  browserProxyArgs,
  HeadlessBrowserService,
} from "@server/services/headless-browser.service";
import { PROXY_CHECK_BODY, PROXY_CHECK_URL } from "@server/browser-egress/proxy";
import { config } from "@server/config/env";

type Internals = { getBrowser(): Promise<unknown> };
type GoTo = (url: string, options?: unknown) => Promise<{ text(): Promise<string> } | undefined>;

/** What loading the egress proxy's check page gives in a browser that uses the proxy. */
const proxiedGoto: GoTo = async (url) =>
  url === PROXY_CHECK_URL ? { text: async () => PROXY_CHECK_BODY } : undefined;

function mockPage(renderedLength = 100, goto: GoTo = proxiedGoto) {
  return {
    setBypassServiceWorker: jest.fn(async () => undefined),
    evaluateOnNewDocument: jest.fn(async (_script: string) => undefined),
    setRequestInterception: jest.fn(async () => undefined),
    on: jest.fn(),
    goto: jest.fn(goto),
    evaluate: jest.fn(async () => renderedLength),
    content: jest.fn(async () => "<html><body>Hi</body></html>"),
  };
}

function mockBrowser(page = mockPage()) {
  const context = {
    newPage: jest.fn(async () => page),
    close: jest.fn(async () => undefined),
  };
  const remote = {
    connected: true,
    on: jest.fn(),
    disconnect: jest.fn(async () => undefined),
    close: jest.fn(async () => undefined),
    createBrowserContext: jest.fn(async () => context),
  };
  connect.mockResolvedValue(remote);
  launch.mockResolvedValue(remote);
  return { page, context, remote };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("remote browser", () => {
  it("connects by IP and disconnects on shutdown without closing the browser", async () => {
    const { remote } = mockBrowser();
    const service = new HeadlessBrowserService();

    await (service as unknown as Internals).getBrowser();
    await service.shutdown();

    expect(connect).toHaveBeenCalledWith({ browserURL: "http://172.20.0.5:9223" });
    expect(launch).not.toHaveBeenCalled();
    expect(remote.disconnect).toHaveBeenCalled();
    expect(remote.close).not.toHaveBeenCalled();
  });

  it("reports an unreachable browser and does not launch one locally", async () => {
    connect.mockRejectedValue(new Error("ECONNREFUSED"));
    const service = new HeadlessBrowserService();

    await expect((service as unknown as Internals).getBrowser()).rejects.toThrow(
      "CHROME_REMOTE_URL",
    );
    expect(launch).not.toHaveBeenCalled();
  });

  it("reaches a browser behind a unix socket", async () => {
    const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hay-browser-")), "d.sock");
    const devtools = http.createServer((req, res) => {
      res.end(
        req.url === "/json/version"
          ? JSON.stringify({ webSocketDebuggerUrl: "ws://localhost/devtools/browser/abc-123" })
          : "{}",
      );
    });
    await new Promise<void>((resolve) => devtools.listen(socketPath, resolve));
    mockBrowser();
    const previous = config.scraper.chromeRemoteUrl;
    Object.assign(config.scraper, { chromeRemoteUrl: `unix:${socketPath}` });
    try {
      await (new HeadlessBrowserService() as unknown as Internals).getBrowser();
    } finally {
      Object.assign(config.scraper, { chromeRemoteUrl: previous });
      devtools.close();
    }

    expect(connect).toHaveBeenCalledWith({
      browserWSEndpoint: `ws+unix:${socketPath}:/devtools/browser/abc-123`,
    });
  });
});

describe("egress proxy check", () => {
  it("loads the proxy's check page in a throwaway context before the browser is used", async () => {
    const { page, context, remote } = mockBrowser();

    await (new HeadlessBrowserService() as unknown as Internals).getBrowser();

    expect(page.goto).toHaveBeenCalledWith(PROXY_CHECK_URL, expect.anything());
    expect(remote.createBrowserContext).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
  });

  it.each<[string, GoTo]>([
    ["cannot load the check page", async () => Promise.reject(new Error("ERR_CONNECTION_REFUSED"))],
    ["gets something else at the check address", async () => ({ text: async () => "<html>" })],
  ])("renders nothing in a browser that %s", async (_case, goto) => {
    const { page, remote } = mockBrowser(mockPage(100, goto));
    const service = new HeadlessBrowserService();

    await expect(service.renderPage("https://site.example/")).rejects.toThrow(
      "browser egress proxy",
    );

    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.goto).not.toHaveBeenCalledWith("https://site.example/", expect.anything());
    expect(remote.disconnect).toHaveBeenCalled();
    // The next render checks again rather than trusting the refused browser.
    await expect(service.renderPage("https://site.example/")).rejects.toThrow(
      "browser egress proxy",
    );
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("starts and checks one browser for renders that begin together", async () => {
    const { page } = mockBrowser();
    const service = new HeadlessBrowserService();

    await Promise.all([
      service.renderPage("https://site.example/a"),
      service.renderPage("https://site.example/b"),
    ]);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(page.goto.mock.calls.filter(([url]) => url === PROXY_CHECK_URL)).toHaveLength(1);
  });
});

describe("renderPage", () => {
  it("renders only https pages", async () => {
    mockBrowser();
    await expect(new HeadlessBrowserService().renderPage("http://site.example/")).rejects.toThrow(
      "Only https",
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it("uses a throwaway browser context without uninterceptable network APIs", async () => {
    const { page, context, remote } = mockBrowser();

    await expect(
      new HeadlessBrowserService().renderPage("https://site.example/"),
    ).resolves.toContain("Hi");

    expect(remote.createBrowserContext).toHaveBeenCalled();
    expect(context.close).toHaveBeenCalled();
    const script = page.evaluateOnNewDocument.mock.calls[0][0];
    for (const name of ['"WebSocket"', '"Worker"', '"SharedWorker"', '"serviceWorker"']) {
      expect(script).toContain(name);
    }
  });

  it("refuses an oversized rendered page before reading it", async () => {
    const { page, context } = mockBrowser(mockPage(20 * 1024 * 1024));

    await expect(new HeadlessBrowserService().renderPage("https://site.example/")).rejects.toThrow(
      /too large/,
    );

    expect(page.content).not.toHaveBeenCalled();
    expect(context.close).toHaveBeenCalled();
  });
});

describe("local browser", () => {
  async function launchLocally(): Promise<{ service: HeadlessBrowserService; args: string[] }> {
    const previous = { ...config.scraper };
    Object.assign(config.scraper, {
      chromeRemoteUrl: undefined,
      chromeExecutablePath: process.execPath,
    });
    mockBrowser();
    const service = new HeadlessBrowserService();
    try {
      await (service as unknown as Internals).getBrowser();
    } finally {
      Object.assign(config.scraper, previous);
    }
    const { args } = launch.mock.calls[0][0] as { args: string[] };
    return { service, args };
  }

  it("keeps Chromium's popup blocker on", async () => {
    const { service } = await launchLocally();
    await service.shutdown();
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ ignoreDefaultArgs: ["--disable-popup-blocking"] }),
    );
  });

  it("starts Chromium with its own egress proxy as the only route", async () => {
    const { service, args } = await launchLocally();
    const proxy = args.find((arg) => arg.startsWith("--proxy-server="));
    const address = /^--proxy-server=http:\/\/(127\.0\.0\.1:\d+)$/.exec(proxy ?? "")?.[1];
    try {
      expect(args).toEqual(expect.arrayContaining(BROWSER_LAUNCH_ARGS));
      expect(args).toEqual(expect.arrayContaining(browserProxyArgs(address ?? "")));
      // The proxy is really listening there.
      const [host, port] = (address ?? "").split(":");
      const body = await new Promise<string>((resolve, reject) => {
        http
          .get({ host, port: Number(port), path: PROXY_CHECK_URL }, (res) => {
            let text = "";
            res.on("data", (chunk) => (text += chunk));
            res.on("end", () => resolve(text));
          })
          .on("error", reject);
      });
      expect(body).toBe(PROXY_CHECK_BODY);
    } finally {
      await service.shutdown();
    }
  });
});

describe("proxy flags", () => {
  it("sends every scheme to the proxy, loopback included, and resolves nothing locally", () => {
    expect(browserProxyArgs("127.0.0.1:3128")).toEqual([
      "--proxy-server=http://127.0.0.1:3128",
      "--proxy-bypass-list=<-loopback>",
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    ]);
    expect(BROWSER_LAUNCH_ARGS).toEqual(
      expect.arrayContaining([
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--disable-background-networking",
      ]),
    );
  });

  it("the browser image starts Chromium with the same flags", () => {
    const entrypoint = fs.readFileSync(
      path.resolve(__dirname, "../../../scripts/browser-entrypoint.sh"),
      "utf8",
    );
    for (const flag of [...BROWSER_LAUNCH_ARGS, ...browserProxyArgs("127.0.0.1:3128")]) {
      expect(entrypoint).toContain(flag);
    }
    expect(entrypoint).not.toMatch(/ignore-certificate-errors|proxy-bypass-list=(?!<-loopback>)/);
  });
});
