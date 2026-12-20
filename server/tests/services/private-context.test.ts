import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockMerge = jest.fn<(...args: unknown[]) => Promise<void>>();
jest.mock("@server/lib/logger", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));
jest.mock("@server/services/conversation-secret.service", () => ({
  conversationSecretService: { mergeVisitorSecrets: (...args: unknown[]) => mockMerge(...args) },
}));

import {
  MAX_SECRETS,
  MAX_SECRET_VALUE_LENGTH,
  createSecretRedactor,
  rememberPrivateContext,
  sanitizePrivateContext,
} from "@server/services/private-context";

beforeEach(() => {
  mockMerge.mockReset();
  mockMerge.mockResolvedValue(undefined);
});

describe("sanitizePrivateContext", () => {
  it("keeps string values and drops everything else without throwing", () => {
    expect(
      sanitizePrivateContext({
        bearerToken: "tok",
        n: 5,
        o: { a: 1 },
        empty: "",
        nul: null,
        "": "x",
        ["k".repeat(129)]: "x",
        big: "x".repeat(MAX_SECRET_VALUE_LENGTH + 1),
      }),
    ).toEqual({ bearerToken: "tok" });
  });

  it.each([null, undefined, "text", 5, ["a"]])("returns {} for %p", (input) => {
    expect(sanitizePrivateContext(input)).toEqual({});
  });

  it("caps the number of keys", () => {
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, "v"]));
    expect(Object.keys(sanitizePrivateContext(many))).toHaveLength(MAX_SECRETS);
  });

  it("refuses prototype keys", () => {
    const input = JSON.parse('{"__proto__":"x","constructor":"y","ok":"z"}');
    const clean = sanitizePrivateContext(input);
    expect(Object.keys(clean)).toEqual(["ok"]);
  });
});

describe("rememberPrivateContext", () => {
  it("stores only the sanitized values, capped", async () => {
    await rememberPrivateContext("c1", { bearerToken: "tok", bad: 1 });
    expect(mockMerge).toHaveBeenCalledWith("c1", { bearerToken: "tok" }, MAX_SECRETS);
  });

  it("does nothing for an empty or invalid input", async () => {
    await rememberPrivateContext("c1", undefined);
    await rememberPrivateContext("c1", { a: 1 });
    expect(mockMerge).not.toHaveBeenCalled();
  });

  it("does not throw when storage fails", async () => {
    mockMerge.mockRejectedValue(new Error("redis down with token-value"));
    await expect(rememberPrivateContext("c1", { a: "b" })).resolves.toBeUndefined();
  });
});

describe("createSecretRedactor", () => {
  const TOKEN = "eyJhbGciOi.payload+/=.sig";

  it("redacts strings, arrays and nested objects, and keeps other values", () => {
    const redact = createSecretRedactor([TOKEN]);
    expect(
      redact({
        a: `Bearer ${TOKEN}`,
        list: [TOKEN, 1, null, { deep: `x ${TOKEN} y` }],
        n: 3,
        ok: true,
      }),
    ).toEqual({
      a: "Bearer [redacted]",
      list: ["[redacted]", 1, null, { deep: "x [redacted] y" }],
      n: 3,
      ok: true,
    });
  });

  it("also catches the JSON-escaped and URL-encoded forms", () => {
    const value = 'tok"en/with\\chars-12345';
    const redact = createSecretRedactor([value]);
    const out = JSON.stringify(
      redact({ text: JSON.stringify({ echoed: value }), url: `?t=${encodeURIComponent(value)}` }),
    );
    expect(out).not.toContain("with\\\\\\\\chars");
    expect(out).not.toContain(encodeURIComponent(value));
    expect(out).not.toContain("chars-12345");
  });

  it("also catches slash-escaped JSON, lower-case URL, HTML-escaped and base64 forms", () => {
    const secret = "tok/en+a&b=<c>";
    const redact = createSecretRedactor([secret]);
    const forms = [
      "tok\\/en+a&b=<c>",
      encodeURIComponent(secret).toLowerCase().replace("tok", "tok"),
      "tok/en+a&amp;b=&lt;c&gt;",
      Buffer.from(secret).toString("base64"),
      Buffer.from(secret).toString("base64url"),
    ];
    for (const form of forms) {
      expect(redact(`echo ${form} end`)).toBe("echo [redacted] end");
    }
  });

  it("skips values under the threshold", () => {
    const redact = createSecretRedactor(["short", "1234567"]);
    expect(redact({ t: "short 1234567" })).toEqual({ t: "short 1234567" });
  });

  it("redacts a value of exactly the threshold length", () => {
    expect(createSecretRedactor(["12345678"])({ t: "id 12345678" })).toEqual({
      t: "id [redacted]",
    });
  });

  it("drops what is nested too deeply to check", () => {
    let deep: Record<string, unknown> = { leaf: TOKEN };
    for (let i = 0; i < 30; i++) deep = { next: deep };
    expect(JSON.stringify(createSecretRedactor([TOKEN])(deep))).not.toContain(TOKEN);
  });
});
