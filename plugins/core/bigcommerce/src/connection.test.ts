import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeStoreHash, readCredentials, validate } from "./connection.js";

const config = (values: Record<string, unknown>) => ({
  getOptional: <T>(key: string) => values[key] as T | undefined,
});

describe("normalizeStoreHash", () => {
  it("accepts the hash, an API path or the control panel host", () => {
    expect(normalizeStoreHash(" ABC123xyz0 ")).toBe("abc123xyz0");
    expect(normalizeStoreHash("https://api.bigcommerce.com/stores/abc123xyz0/v3/")).toBe(
      "abc123xyz0",
    );
    expect(normalizeStoreHash("stores/abc123xyz0")).toBe("abc123xyz0");
    expect(normalizeStoreHash("https://store-abc123xyz0.mybigcommerce.com/manage")).toBe(
      "abc123xyz0",
    );
  });

  it("refuses anything that is not a plain hash", () => {
    for (const bad of [
      "",
      "ab",
      "abc/../def",
      "my store",
      "evil.com",
      "abc123?x=1",
      "abc_123",
      "a".repeat(40),
    ]) {
      expect(normalizeStoreHash(bad)).toBeUndefined();
    }
    expect(
      normalizeStoreHash("https://api.bigcommerce.com/stores/ab%2F..%2Fx/v3/"),
    ).toBeUndefined();
  });

  it("needs both the hash and the token", () => {
    expect(readCredentials(config({ storeHash: "abc123", accessToken: " t " }))).toEqual({
      storeHash: "abc123",
      accessToken: "t",
    });
    expect(readCredentials(config({ storeHash: "abc123" }))).toBeNull();
    expect(readCredentials(config({ storeHash: "bad hash", accessToken: "t" }))).toBeNull();
  });
});

describe("validate", () => {
  afterEach(() => vi.unstubAllGlobals());
  const creds = { storeHash: "abc123", accessToken: "tok-secret" };

  function stub(statusFor: (path: string) => number, body: unknown = { name: "Acme" }) {
    const fetch = vi.fn(async (url: string) => {
      const path = new URL(url).pathname + new URL(url).search;
      return new Response(JSON.stringify(body), { status: statusFor(path) });
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("checks the store and each scope on the fixed host, with the token header", async () => {
    const fetch = stub(() => 200);
    await expect(validate(creds)).resolves.toBe("Acme");
    const urls = fetch.mock.calls.map(([url]) => url as string);
    expect(urls[0]).toBe("https://api.bigcommerce.com/stores/abc123/v2/store");
    expect(urls.every((u) => u.startsWith("https://api.bigcommerce.com/stores/abc123/"))).toBe(
      true,
    );
    expect(urls).toHaveLength(4);
    const init = fetch.mock.calls[0][1] as unknown as {
      headers: Record<string, string>;
      signal?: AbortSignal;
    };
    expect(init.headers["X-Auth-Token"]).toBe("tok-secret");
    // Every check has a timeout, so a hung API cannot stall the connect step.
    for (const [, each] of fetch.mock.calls) {
      expect((each as unknown as { signal?: AbortSignal }).signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("explains a rejected token without echoing it", async () => {
    stub(() => 401);
    const message = await validate(creds).then(
      () => "",
      (e: Error) => e.message,
    );
    expect(message).toMatch(/rejected the access token/);
    expect(message).not.toMatch(/tok-secret/);
  });

  it("explains a wrong store hash", async () => {
    stub(() => 404);
    await expect(validate(creds)).rejects.toThrow(/No BigCommerce store with the hash "abc123"/);
  });

  it("names every missing scope", async () => {
    stub((path) =>
      path.startsWith("/stores/abc123/v2/orders") || path.includes("customers") ? 403 : 200,
    );
    await expect(validate(creds)).rejects.toThrow(/Orders \(modify\), Customers \(read-only\)/);
  });

  it("reports a server error", async () => {
    stub(() => 500);
    await expect(validate(creds)).rejects.toThrow(/HTTP 500/);
  });
});
