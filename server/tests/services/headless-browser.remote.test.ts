/**
 * With CHROME_REMOTE_URL set the service attaches to that browser and never
 * launches one locally, even when the remote one is down.
 */
import { describe, it, expect, beforeEach, jest } from "@jest/globals";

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

const browser = { connected: true, on: jest.fn(), disconnect: jest.fn(async () => undefined) };
const connect = jest.fn<(options: unknown) => Promise<unknown>>();
const launch = jest.fn<(options: unknown) => Promise<unknown>>();
jest.mock("puppeteer-core", () => ({ __esModule: true, default: { connect, launch } }));

import { HeadlessBrowserService } from "@server/services/headless-browser.service";
import { config } from "@server/config/env";

type Internals = { getBrowser(): Promise<unknown> };

beforeEach(() => {
  jest.clearAllMocks();
});

describe("remote browser", () => {
  it("connects by IP and disconnects on shutdown without closing the browser", async () => {
    connect.mockResolvedValue(browser);
    const service = new HeadlessBrowserService();

    await (service as unknown as Internals).getBrowser();
    await service.shutdown();

    expect(connect).toHaveBeenCalledWith({ browserURL: "http://172.20.0.5:9223" });
    expect(launch).not.toHaveBeenCalled();
    expect(browser.disconnect).toHaveBeenCalled();
  });

  it("reports an unreachable browser and does not launch one locally", async () => {
    connect.mockRejectedValue(new Error("ECONNREFUSED"));
    const service = new HeadlessBrowserService();

    await expect((service as unknown as Internals).getBrowser()).rejects.toThrow(
      "CHROME_REMOTE_URL",
    );
    expect(launch).not.toHaveBeenCalled();
  });
});

function mockPage(renderedLength = 100) {
  return {
    setBypassServiceWorker: jest.fn(async () => undefined),
    evaluateOnNewDocument: jest.fn(async (_script: string) => undefined),
    setRequestInterception: jest.fn(async () => undefined),
    on: jest.fn(),
    goto: jest.fn(async () => undefined),
    evaluate: jest.fn(async () => renderedLength),
    content: jest.fn(async () => "<html><body>Hi</body></html>"),
  };
}

function mockBrowser(page = mockPage()) {
  const context = {
    newPage: jest.fn(async () => page),
    close: jest.fn(async () => undefined),
  };
  const remote = { ...browser, createBrowserContext: jest.fn(async () => context) };
  connect.mockResolvedValue(remote);
  return { page, context, remote };
}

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
  it("keeps Chromium's popup blocker on", async () => {
    const previous = { ...config.scraper };
    Object.assign(config.scraper, {
      chromeRemoteUrl: undefined,
      chromeExecutablePath: process.execPath,
    });
    launch.mockResolvedValue(browser);
    try {
      await (new HeadlessBrowserService() as unknown as Internals).getBrowser();
    } finally {
      Object.assign(config.scraper, previous);
    }
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ ignoreDefaultArgs: ["--disable-popup-blocking"] }),
    );
  });
});
