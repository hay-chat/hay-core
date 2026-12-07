/**
 * The shared helpers: input normalising, the request helper (auth, retries,
 * error mapping) and custom field resolution.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { mockFetch } = require("./harness");
const { requireEmail, parseTags, fold, centsToAmount, matchByName } = require("../lib/input");
const { drip, parseErrorBody } = require("../lib/http");
const api = require("../lib/drip");
const { shapeSubscriber } = require("../lib/format");
const { parseKind, allowedNames } = require("../tools/engagement");
const { BASE, FIELDS, NOT_FOUND, UNAUTHORIZED, RATE_LIMITED, subscriber } = require("./fixtures");

beforeEach(() => {
  process.env.DRIP_API_TOKEN = "secret-token";
  process.env.DRIP_ACCOUNT_ID = "9999999";
});

describe("input", () => {
  it("normalises emails and refuses what is not one", () => {
    expect(requireEmail("  Ana@Example.COM ")).toBe("ana@example.com");
    expect(() => requireEmail("ana@")).toThrow(/not a valid email/);
    expect(() => requireEmail("")).toThrow(/Give the customer's email/);
  });

  it("parses tags from arrays or comma lists without duplicates", () => {
    expect(parseTags("vip, chat-lead, VIP ,")).toEqual(["vip", "chat-lead"]);
    expect(parseTags(["a", " b "])).toEqual(["a", "b"]);
    expect(parseTags(undefined)).toEqual([]);
  });

  it("folds case, accents and separators", () => {
    expect(fold(" Shirt_Size ")).toBe("shirt size");
    expect(fold("Promoção-Verão")).toBe("promocao verao");
  });

  it("turns cents into an amount", () => {
    expect(centsToAmount(10050)).toBe(100.5);
    expect(centsToAmount("x")).toBeUndefined();
  });

  it("matches by id, exact name, then unique partial; lists candidates otherwise", () => {
    const records = [
      { id: "1", name: "Welcome series" },
      { id: "2", name: "Welcome series VIP" },
      { id: "3", name: "Winback" },
    ];
    expect(matchByName(records, "2", { what: "campaign" }).name).toBe("Welcome series VIP");
    expect(matchByName(records, "welcome SERIES", { what: "campaign" }).id).toBe("1");
    expect(matchByName(records, "winb", { what: "campaign" }).id).toBe("3");
    expect(() => matchByName(records, "welcome", { what: "campaign" })).toThrow(
      /More than one campaign/,
    );
    expect(() => matchByName(records, "black friday", { what: "campaign" })).toThrow(
      /Options: Welcome series/,
    );
  });

  it("reads the kind of sequence and the allowed names", () => {
    expect(parseKind("Email series")).toBe("campaign");
    expect(parseKind("automation workflow")).toBe("workflow");
    expect(parseKind("")).toBeUndefined();
    expect(allowedNames({ DRIP_ALLOWED_SEQUENCES: " Welcome series ,, Winback" })).toEqual([
      "welcome series",
      "winback",
    ]);
  });
});

describe("shapeSubscriber", () => {
  it("keeps what a reply needs and drops tracking data, links and empties", () => {
    const shaped = shapeSubscriber(subscriber(), { staff: true });
    expect(shaped).toMatchObject({
      name: "Ana Souza",
      status: "active",
      deliverable: true,
      tags: ["Customer", "SEO"],
      customFields: { shirt_size: "Medium" },
      lifetimeValue: 100.5,
      leadScore: 72,
    });
    expect(shaped).not.toHaveProperty("ipAddress");
    expect(JSON.stringify(shaped)).not.toMatch(/111\.111|Chrome|href|empty_field/);
  });

  it("keeps the merchant's own data (custom fields, value, lead score) from a customer", () => {
    const shaped = shapeSubscriber(subscriber());
    expect(shaped).toMatchObject({ name: "Ana Souza", tags: ["Customer", "SEO"] });
    for (const key of ["customFields", "lifetimeValue", "leadScore", "prospect"]) {
      expect(shaped).not.toHaveProperty(key);
    }
  });
});

describe("drip request helper", () => {
  it("sends Basic auth with the token as username, a JSON body and a neutral User-Agent", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: `${BASE}/events`, reply: () => ({ status: 204, body: null }) },
    ]);
    await drip("POST", "/events", { body: { events: [] } });
    const [call] = calls;
    expect(call.url.origin).toBe("https://api.getdrip.com");
    expect(call.init.headers.Authorization).toBe(
      `Basic ${Buffer.from("secret-token:").toString("base64")}`,
    );
    expect(call.init.headers["Content-Type"]).toBe("application/json");
    expect(call.init.headers["User-Agent"]).not.toMatch(/hay/i);
  });

  it("explains a rejected token without echoing it", async () => {
    mockFetch([{ path: `${BASE}/tags`, reply: () => UNAUTHORIZED }]);
    const err = await drip("GET", "/tags").catch((e) => e);
    expect(err.code).toBe("AUTH_FAILED");
    expect(err.message).toMatch(/paste a current API token/);
    expect(JSON.stringify({ message: err.message, details: err.details })).not.toMatch(
      /secret-token/,
    );
  });

  it("relays Drip's validation messages", async () => {
    mockFetch([
      {
        method: "POST",
        path: `${BASE}/subscribers`,
        reply: () => ({
          status: 422,
          body: {
            errors: [
              {
                code: "email_error",
                attribute: "email",
                message: "Email must be a valid email address",
              },
            ],
          },
        }),
      },
    ]);
    const err = await drip("POST", "/subscribers", { body: {} }).catch((e) => e);
    expect(err.code).toBe("BAD_INPUT");
    expect(err.message).toBe("Drip refused: Email must be a valid email address");
  });

  it("maps a 404 to NOT_FOUND and a 403 to SCOPE_MISSING", async () => {
    mockFetch([
      { path: `${BASE}/a`, reply: () => NOT_FOUND },
      {
        path: `${BASE}/b`,
        reply: () => ({
          status: 403,
          body: { errors: [{ code: "authorization_error", message: "You are not authorized" }] },
        }),
      },
    ]);
    expect((await drip("GET", "/a").catch((e) => e)).code).toBe("NOT_FOUND");
    expect((await drip("GET", "/b").catch((e) => e)).code).toBe("SCOPE_MISSING");
  });

  it("retries a GET on 5xx, then reports PROVIDER_DOWN", async () => {
    const { calls } = mockFetch([
      { path: `${BASE}/tags`, reply: () => ({ status: 503, body: {} }) },
    ]);
    const err = await drip("GET", "/tags").catch((e) => e);
    expect(err.code).toBe("PROVIDER_DOWN");
    expect(calls).toHaveLength(3);
  }, 10000);

  it("retries a 429 for any method, then reports RATE_LIMITED", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: `${BASE}/events`, reply: () => RATE_LIMITED },
    ]);
    const err = await drip("POST", "/events", { body: {} }).catch((e) => e);
    expect(err).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(calls).toHaveLength(3);
  }, 10000);

  it("never replays a write that failed on Drip's side or in transit", async () => {
    const { calls } = mockFetch([
      { method: "POST", path: `${BASE}/events`, reply: () => ({ status: 502, body: {} }) },
    ]);
    expect((await drip("POST", "/events", { body: {} }).catch((e) => e)).code).toBe(
      "OUTCOME_UNKNOWN",
    );
    expect(calls).toHaveLength(1);

    let attempts = 0;
    global.fetch = async () => {
      attempts += 1;
      throw new Error("socket hang up");
    };
    expect((await drip("POST", "/events", { body: {} }).catch((e) => e)).code).toBe(
      "OUTCOME_UNKNOWN",
    );
    expect(attempts).toBe(1);
  });

  it("refuses to run without credentials", async () => {
    delete process.env.DRIP_API_TOKEN;
    expect((await drip("GET", "/tags").catch((e) => e)).code).toBe("INTERNAL");
  });

  it("parses both Drip error shapes", () => {
    expect(
      parseErrorBody(
        JSON.stringify({ errors: [{ code: "presence_error", message: "Email is required" }] }),
      ),
    ).toEqual(["Email is required"]);
    expect(parseErrorBody(JSON.stringify({ message: "API rate limit exceeded." }))).toEqual([
      "API rate limit exceeded.",
    ]);
    expect(parseErrorBody("<html>")).toEqual([]);
  });
});

describe("custom fields", () => {
  it("maps names onto the account's identifiers and refuses unknown ones", async () => {
    mockFetch([{ path: `${BASE}/custom_field_identifiers`, reply: () => FIELDS }]);
    expect(
      await api.resolveCustomFields({ "Shirt size": "M", favorite_color: 3, blank: " " }),
    ).toEqual({
      shirt_size: "M",
      favorite_color: "3",
    });
    await expect(api.resolveCustomFields({ "Pet name": "Rex" })).rejects.toThrow(
      /no custom field called "Pet name".*shirt_size, favorite_color/,
    );
  });

  it("skips the lookup when there is nothing to map", async () => {
    const { calls } = mockFetch([]);
    expect(await api.resolveCustomFields(undefined)).toEqual({});
    expect(calls).toEqual([]);
  });
});
