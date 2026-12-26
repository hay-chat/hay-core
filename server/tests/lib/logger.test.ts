import { describe, it, expect, jest } from "@jest/globals";
import pino from "pino";
import { QueryFailedError } from "typeorm";
import {
  redactString,
  serializeError,
  REDACT_PATHS,
  REDACT_CENSOR,
} from "../../lib/logger/redaction";

// Mock config before importing logger
jest.mock("../../config/env", () => ({
  config: {
    logging: { level: "debug", debug: false },
    isProduction: false,
    isDevelopment: true,
    isTest: true,
  },
}));

describe("PII Redaction", () => {
  describe("redactString", () => {
    it("redacts email addresses", () => {
      const input = "User john.doe@example.com logged in";
      expect(redactString(input)).toBe("User [EMAIL_REDACTED] logged in");
    });

    it("redacts multiple email addresses", () => {
      const input = "From alice@example.com to bob@company.org";
      expect(redactString(input)).toBe("From [EMAIL_REDACTED] to [EMAIL_REDACTED]");
    });

    it("redacts US phone numbers", () => {
      const input = "Call 555-123-4567 for support";
      expect(redactString(input)).toBe("Call [PHONE_REDACTED] for support");
    });

    it("redacts US phone numbers with parentheses", () => {
      const input = "Phone: (555) 123-4567";
      expect(redactString(input)).toBe("Phone: [PHONE_REDACTED]");
    });

    it("redacts US phone numbers with +1 prefix", () => {
      const input = "Number: +1-555-123-4567";
      expect(redactString(input)).toBe("Number: [PHONE_REDACTED]");
    });

    it("redacts international phone numbers", () => {
      const input = "Call +44 7911 123456";
      expect(redactString(input)).toBe("Call [PHONE_REDACTED]");
    });

    it("redacts multiple PII types in a single message", () => {
      const input = "User jane@example.com called from +1-555-123-4567";
      const result = redactString(input);
      expect(result).not.toContain("jane@example.com");
      expect(result).not.toContain("555-123-4567");
      expect(result).toContain("[EMAIL_REDACTED]");
      expect(result).toContain("[PHONE_REDACTED]");
    });

    it("does not redact non-PII content", () => {
      const input = "Server started on port 3001 with 4 workers";
      expect(redactString(input)).toBe(input);
    });

    it("handles empty strings", () => {
      expect(redactString("")).toBe("");
    });

    it("preserves URLs without email-like patterns", () => {
      const input = "Visit https://example.com/path for docs";
      expect(redactString(input)).toBe(input);
    });

    it("redacts email in URLs", () => {
      const input = "Callback: https://example.com?email=user@test.com";
      expect(redactString(input)).not.toContain("user@test.com");
    });

    it("redacts JWT tokens", () => {
      const input = "Token: eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiIxMjMifQ.dummysignature12345";
      expect(redactString(input)).toContain("[TOKEN_REDACTED]");
      expect(redactString(input)).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    });

    it("redacts Bearer tokens", () => {
      const input = "Authorization: Bearer abc123.def456.ghi789";
      expect(redactString(input)).toContain("Bearer [TOKEN_REDACTED]");
      expect(redactString(input)).not.toContain("abc123.def456.ghi789");
    });
  });

  describe("redactString on long unbroken input", () => {
    it.each([
      ["a single repeated character", "a".repeat(65_536)],
      ["a repeated token prefix", "eyJ".repeat(21_845)],
    ])("stays fast for %s", (_label, input) => {
      const start = performance.now();
      redactString(input);
      expect(performance.now() - start).toBeLessThan(1000);
    });

    it("still redacts an address inside a sentence", () => {
      expect(redactString("mail bob@example.com now")).toBe("mail [EMAIL_REDACTED] now");
    });

    it.each([
      ['"', '"'],
      ["token=", ""],
    ])("still redacts a JWT after %s", (before, after) => {
      const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiIxMjMifQ.dummysignature12345";
      expect(redactString(`${before}${jwt}${after}`)).toBe(`${before}[TOKEN_REDACTED]${after}`);
    });
  });

  describe("REDACT_PATHS", () => {
    it("includes common credential fields", () => {
      expect(REDACT_PATHS).toContain("password");
      expect(REDACT_PATHS).toContain("token");
      expect(REDACT_PATHS).toContain("apiKey");
      expect(REDACT_PATHS).toContain("secret");
      expect(REDACT_PATHS).toContain("accessToken");
      expect(REDACT_PATHS).toContain("refreshToken");
    });

    it("includes personal data fields", () => {
      expect(REDACT_PATHS).toContain("email");
      expect(REDACT_PATHS).toContain("phone");
      expect(REDACT_PATHS).toContain("ssn");
      expect(REDACT_PATHS).toContain("creditCard");
    });

    it("includes email variant fields (newEmail, oldEmail, to, from, etc.)", () => {
      expect(REDACT_PATHS).toContain("newEmail");
      expect(REDACT_PATHS).toContain("oldEmail");
      expect(REDACT_PATHS).toContain("userEmail");
      expect(REDACT_PATHS).toContain("toEmail");
      expect(REDACT_PATHS).toContain("fromEmail");
      expect(REDACT_PATHS).toContain("to");
      expect(REDACT_PATHS).toContain("from");
      expect(REDACT_PATHS).toContain("fromAddress");
      expect(REDACT_PATHS).toContain("replyTo");
      expect(REDACT_PATHS).toContain("cc");
      expect(REDACT_PATHS).toContain("bcc");
      // Nested variants
      expect(REDACT_PATHS).toContain("*.to");
      expect(REDACT_PATHS).toContain("*.from");
      expect(REDACT_PATHS).toContain("*.newEmail");
    });

    it("includes URL/key fields that may embed tokens or PII", () => {
      expect(REDACT_PATHS).toContain("verificationUrl");
      expect(REDACT_PATHS).toContain("resetUrl");
      expect(REDACT_PATHS).toContain("callbackUrl");
      expect(REDACT_PATHS).toContain("key");
      // Nested variants
      expect(REDACT_PATHS).toContain("*.verificationUrl");
      expect(REDACT_PATHS).toContain("*.key");
    });

    it("includes authorization headers", () => {
      expect(REDACT_PATHS).toContain("headers.authorization");
      expect(REDACT_PATHS).toContain("headers.Authorization");
    });

    it("includes nested wildcard paths at multiple depths", () => {
      expect(REDACT_PATHS).toContain("*.email");
      expect(REDACT_PATHS).toContain("*.password");
      expect(REDACT_PATHS).toContain("*.token");
      // Depth 2 paths
      expect(REDACT_PATHS).toContain("*.*.email");
      expect(REDACT_PATHS).toContain("*.*.password");
      expect(REDACT_PATHS).toContain("*.*.token");
      expect(REDACT_PATHS).toContain("*.*.secret");
    });

    it("includes IP address fields", () => {
      expect(REDACT_PATHS).toContain("ipAddress");
      expect(REDACT_PATHS).toContain("ip_address");
      expect(REDACT_PATHS).toContain("ip");
      expect(REDACT_PATHS).toContain("*.ip");
    });

    it("includes PII fields aligned with privacy.service.ts", () => {
      expect(REDACT_PATHS).toContain("firstName");
      expect(REDACT_PATHS).toContain("first_name");
      expect(REDACT_PATHS).toContain("lastName");
      expect(REDACT_PATHS).toContain("last_name");
      expect(REDACT_PATHS).toContain("name");
      expect(REDACT_PATHS).toContain("address");
      expect(REDACT_PATHS).toContain("userAgent");
      expect(REDACT_PATHS).toContain("user_agent");
      // Nested variants
      expect(REDACT_PATHS).toContain("*.firstName");
      expect(REDACT_PATHS).toContain("*.lastName");
      expect(REDACT_PATHS).toContain("*.userAgent");
    });

    it("includes nested header paths", () => {
      expect(REDACT_PATHS).toContain("*.headers.authorization");
      expect(REDACT_PATHS).toContain("*.headers.cookie");
    });
  });

  describe("REDACT_CENSOR", () => {
    it("uses [REDACTED] as the censor string", () => {
      expect(REDACT_CENSOR).toBe("[REDACTED]");
    });
  });
});

describe("Logger", () => {
  it("creates child logger with module context", async () => {
    const { createLogger } = await import("../../lib/logger");
    const childLogger = createLogger("test-module");
    expect(childLogger).toBeDefined();
    expect(typeof childLogger.info).toBe("function");
    expect(typeof childLogger.error).toBe("function");
    expect(typeof childLogger.warn).toBe("function");
    expect(typeof childLogger.debug).toBe("function");
  });

  it("exposes root logger instance", async () => {
    const { logger } = await import("../../lib/logger");
    expect(logger).toBeDefined();
    expect(typeof logger.info).toBe("function");
  });
});

describe("error serializer", () => {
  const queryError = () =>
    new QueryFailedError(
      "INSERT INTO users",
      ["a@b.co", "$argon2id$x"],
      Object.assign(new Error("dup"), {
        detail: "Key (email)=(a@b.co) already exists.",
        code: "23505",
        constraint: "UQ_x",
        table: "users",
      }),
    );

  it("keeps the diagnostic fields of a query error and none of its values", () => {
    const result = serializeError(queryError());
    const json = JSON.stringify(result);

    expect(json).not.toContain("a@b.co");
    expect(json).not.toContain("$argon2id$");
    expect(result).toMatchObject({
      type: "QueryFailedError",
      message: "dup",
      code: "23505",
      constraint: "UQ_x",
      table: "users",
    });
  });

  it("drops request config and response bodies, keeping the status and cause", () => {
    const error = Object.assign(new Error("Request failed for x@y.co"), {
      config: { headers: { Authorization: "Bearer abc" }, data: "body-value" },
      response: { status: 502, data: "response-value" },
      cause: new Error("socket closed"),
    });

    const result = serializeError(error);
    const json = JSON.stringify(result);

    expect(json).not.toContain("Bearer abc");
    expect(json).not.toContain("body-value");
    expect(json).not.toContain("response-value");
    expect(json).not.toContain("x@y.co");
    expect(result).toMatchObject({ status: 502, cause: { message: "socket closed" } });
  });

  it("passes non-errors through", () => {
    expect(serializeError("plain failure")).toBe("plain failure");
    expect(serializeError(undefined)).toBeUndefined();
  });

  it.each(["err", "error", "cause"])("is applied to the logger's %s key", async (key) => {
    const { logger } = await import("../../lib/logger");
    const stream = (logger as unknown as Record<symbol, { write: (line: string) => void }>)[
      pino.symbols.streamSym
    ];
    const write = jest.spyOn(stream, "write").mockImplementation(() => undefined);

    logger.error({ [key]: queryError() }, "Query failed");

    expect(write).toHaveBeenCalledTimes(1);
    const line = write.mock.calls[0][0];
    write.mockRestore();
    expect(line).toContain("23505");
    expect(line).not.toContain("a@b.co");
    expect(line).not.toContain("$argon2id$");
  });
});
