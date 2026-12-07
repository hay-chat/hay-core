/**
 * The Loggi client: integrator token caching and refresh, the companyId
 * handshake, and HTTP error mapping. The token never appears in results.
 */
import { createRequire } from "node:module";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { TOKEN, ACTIVATE, COMPANY_ID } = require("./fixtures");
const { loggi, accessToken, companyId, resetCache, cacheLifeMs } = require("../lib/client");

const TOKEN_PATH = "/v2/oauth2/token";
const ACTIVATE_PATH = "/v1/integrator/activate";
const PKG = `/v1/companies/${COMPANY_ID}/packages/X/tracking`;
const realFetch = global.fetch;

function thrownAsync(promise) {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err) => err,
  );
}

beforeEach(() => {
  resetCache();
  process.env.LOGGI_CLIENT_ID = "hay-client";
  process.env.LOGGI_CLIENT_SECRET = "hay-secret";
  process.env.LOGGI_INTEGRATION_CODE = "998877";
});

afterEach(() => {
  global.fetch = realFetch;
  vi.useRealTimers();
  for (const k of ["LOGGI_CLIENT_ID", "LOGGI_CLIENT_SECRET", "LOGGI_INTEGRATION_CODE"]) {
    delete process.env[k];
  }
});

const route = (calls) => calls.map((c) => `${c.method} ${c.path}`);
const base = (extra = []) => [
  { method: "POST", path: TOKEN_PATH, reply: () => TOKEN },
  { method: "POST", path: ACTIVATE_PATH, reply: () => ACTIVATE },
  ...extra,
];

describe("accessToken", () => {
  it("posts the integrator credentials as JSON and caches the token", async () => {
    const { calls } = mockFetch(base());
    expect(await accessToken()).toBe("id-token-1");
    expect(await accessToken()).toBe("id-token-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ client_id: "hay-client", client_secret: "hay-secret" });
    expect(calls[0].init.headers["Content-Type"]).toBe("application/json");
  });

  it("fetches a new token once the cached one is about to expire", async () => {
    let n = 0;
    const { calls } = mockFetch([
      { method: "POST", path: TOKEN_PATH, reply: () => ({ idToken: `t${++n}`, expiresIn: "300" }) },
    ]);
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    expect(await accessToken()).toBe("t1");
    vi.setSystemTime(start + 239000);
    expect(await accessToken()).toBe("t1");
    vi.setSystemTime(start + 241000);
    expect(await accessToken()).toBe("t2");
    expect(calls).toHaveLength(2);
  });

  it("keeps a safety margin on short and odd lifetimes", () => {
    expect(cacheLifeMs("300")).toBe(240000);
    expect(cacheLifeMs("3600")).toBe(3540000);
    expect(cacheLifeMs(undefined)).toBe(48000);
  });

  it("maps rejected credentials to AUTH_FAILED without echoing them", async () => {
    mockFetch([
      {
        method: "POST",
        path: TOKEN_PATH,
        reply: () => ({ status: 400, body: { title: "Validation Error", detail: "bad" } }),
      },
    ]);
    const err = await thrownAsync(accessToken());
    expect(err.code).toBe("AUTH_FAILED");
    expect(JSON.stringify({ m: err.message, d: err.details })).not.toContain("hay-secret");
  });

  it("refuses to run without integrator credentials", async () => {
    delete process.env.LOGGI_CLIENT_SECRET;
    const { calls } = mockFetch(base());
    expect((await thrownAsync(accessToken())).code).toBe("AUTH_FAILED");
    expect(calls).toHaveLength(0);
  });
});

describe("companyId", () => {
  it("activates the integrator with the merchant's code and caches the id", async () => {
    const { calls } = mockFetch(base());
    expect(await companyId()).toBe(String(COMPANY_ID));
    expect(await companyId()).toBe(String(COMPANY_ID));
    expect(route(calls)).toEqual([`POST ${TOKEN_PATH}`, `POST ${ACTIVATE_PATH}`]);
    expect(calls[1].query.get("integration_code")).toBe("998877");
    expect(calls[1].query.get("active")).toBe("true");
    expect(calls[1].init.headers.Authorization).toBe("Bearer id-token-1");
  });

  it("answers AUTH_FAILED for an unknown integration code", async () => {
    mockFetch([
      { method: "POST", path: TOKEN_PATH, reply: () => TOKEN },
      {
        method: "POST",
        path: ACTIVATE_PATH,
        reply: () => ({ status: 404, body: { code: 5, message: "Recurso não encontrado" } }),
      },
    ]);
    const err = await thrownAsync(companyId());
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/integration code/);
  });

  it("answers AUTH_FAILED when no integration code is configured", async () => {
    delete process.env.LOGGI_INTEGRATION_CODE;
    mockFetch(base());
    expect((await thrownAsync(companyId())).code).toBe("AUTH_FAILED");
  });
});

describe("loggi()", () => {
  it("refreshes the token once on a 401 and retries", async () => {
    let tokens = 0;
    let hits = 0;
    const { calls } = mockFetch([
      { method: "POST", path: TOKEN_PATH, reply: () => ({ idToken: `t${++tokens}`, expiresIn: "300" }) },
      { method: "POST", path: ACTIVATE_PATH, reply: () => ACTIVATE },
      {
        method: "GET",
        path: PKG,
        reply: () => (++hits === 1 ? { status: 401, body: { code: 16 } } : { packages: [] }),
      },
    ]);
    expect(await loggi("GET", "/packages/X/tracking")).toEqual({ packages: [] });
    const pkgCalls = calls.filter((c) => c.path === PKG);
    expect(pkgCalls.map((c) => c.init.headers.Authorization)).toEqual(["Bearer t1", "Bearer t2"]);
  });

  it("maps a second 401 to AUTH_FAILED", async () => {
    mockFetch(base([{ method: "GET", path: PKG, reply: () => ({ status: 401, body: { code: 16 } }) }]));
    const err = await thrownAsync(loggi("GET", "/packages/X/tracking"));
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).not.toContain("id-token");
  });

  it("maps 403 to SCOPE_MISSING", async () => {
    mockFetch(base([{ method: "GET", path: PKG, reply: () => ({ status: 403, body: { code: 7 } }) }]));
    expect((await thrownAsync(loggi("GET", "/packages/X/tracking"))).code).toBe("SCOPE_MISSING");
  });

  it("retries a 429 once, then answers RATE_LIMITED", async () => {
    const { calls } = mockFetch(
      base([{ method: "GET", path: PKG, reply: () => ({ status: 429, body: { code: 8 } }) }]),
    );
    expect((await thrownAsync(loggi("GET", "/packages/X/tracking"))).code).toBe("RATE_LIMITED");
    expect(calls.filter((c) => c.path === PKG)).toHaveLength(2);
  });

  it("retries a 503 once and succeeds", async () => {
    let hits = 0;
    mockFetch(
      base([
        {
          method: "GET",
          path: PKG,
          reply: () => (++hits === 1 ? { status: 503, body: { code: 14 } } : { packages: [] }),
        },
      ]),
    );
    expect(await loggi("GET", "/packages/X/tracking")).toEqual({ packages: [] });
  });

  it("maps a persistent 500 to PROVIDER_DOWN and a 400 to BAD_INPUT with Loggi's reason", async () => {
    mockFetch(base([{ method: "GET", path: PKG, reply: () => ({ status: 500, body: { code: 13 } }) }]));
    expect((await thrownAsync(loggi("GET", "/packages/X/tracking"))).code).toBe("PROVIDER_DOWN");

    resetCache();
    mockFetch(
      base([
        {
          method: "GET",
          path: PKG,
          reply: () => ({
            status: 400,
            body: {
              code: 9,
              message: "Request with invalid data",
              details: [{ fieldViolations: [{ field: "loggi_key", description: "invalid format" }] }],
            },
          }),
        },
      ]),
    );
    const err = await thrownAsync(loggi("GET", "/packages/X/tracking"));
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toContain("loggi_key: invalid format");
  });

  it("returns null for a 404 when allowed", async () => {
    mockFetch(base([{ method: "GET", path: PKG, reply: () => ({ status: 404, body: { code: 5 } }) }]));
    expect(await loggi("GET", "/packages/X/tracking", { allowNotFound: true })).toBeNull();
  });

  it("answers PROVIDER_DOWN after a repeated network failure", async () => {
    global.fetch = async () => {
      throw new Error("ECONNRESET");
    };
    expect((await thrownAsync(loggi("GET", "/packages/X/tracking"))).code).toBe("PROVIDER_DOWN");
  });
});
