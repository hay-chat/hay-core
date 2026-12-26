/**
 * PII Redaction Module
 *
 * Provides two layers of redaction:
 * 1. Path-based field redaction (for structured log data) - used by Pino's `redact` option
 * 2. Regex-based string sanitization (for freeform log messages)
 */

// --- Layer 1: Path-based field redaction ---

/**
 * Pino redact paths - fields that will be censored in structured log data.
 * Aligned with the sensitive fields list from privacy.service.ts.
 */
/**
 * Sensitive field names that should be redacted at any nesting depth.
 * We generate paths for depths 0, 1, and 2 (i.e., field, *.field, *.*.field).
 */
const SENSITIVE_FIELDS = [
  // Auth & credentials
  "password",
  "token",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "apiKey",
  "api_key",
  "secret",
  "clientSecret",
  "client_secret",
  "webhookSecret",

  // Personal data (aligned with privacy.service.ts sensitiveFields)
  "email",
  "newEmail",
  "oldEmail",
  "userEmail",
  "toEmail",
  "fromEmail",
  "firstName",
  "first_name",
  "lastName",
  "last_name",
  "name",
  "address",
  "phone",
  "phoneNumber",
  "phone_number",
  "ipAddress",
  "ip_address",
  "ip",
  "userAgent",
  "user_agent",
  "ssn",
  "creditCard",
  "credit_card",
  "bankAccount",
  "bank_account",

  // Email message fields (recipient/sender addresses)
  "to",
  "from",
  "fromAddress",
  "replyTo",
  "cc",
  "bcc",

  // URLs/keys that may embed tokens or PII
  "verificationUrl",
  "resetUrl",
  "callbackUrl",
  "key",
];

function buildRedactPaths(): string[] {
  const paths: string[] = [];

  // Generate field, *.field, *.*.field for each sensitive field
  for (const field of SENSITIVE_FIELDS) {
    paths.push(field);
    paths.push(`*.${field}`);
    paths.push(`*.*.${field}`);
  }

  // Headers at top level and one level deep
  const headerFields = [
    "authorization",
    "Authorization",
    "cookie",
    "Cookie",
    "set-cookie",
    "Set-Cookie",
    "x-api-key",
    "X-Api-Key",
    "proxy-authorization",
    "Proxy-Authorization",
  ];
  for (const h of headerFields) {
    paths.push(`headers.${h}`);
    paths.push(`*.headers.${h}`);
  }

  return paths;
}

export const REDACT_PATHS: string[] = buildRedactPaths();

export const REDACT_CENSOR = "[REDACTED]";

// --- Layer 2: Regex-based string sanitization ---

// Email and JWT patterns are bounded so that matching stays fast on long input.
const EMAIL_REGEX = /[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,24}/g;
const US_PHONE_REGEX = /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g;
const INTL_PHONE_REGEX = /\+\d{1,3}[-.\s]?(?:\d[-.\s]?){4,14}\d/g;
const JWT_REGEX =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const BEARER_REGEX = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const BASIC_AUTH_REGEX = /Basic\s+[A-Za-z0-9+/=]+/gi;
const IPV4_REGEX = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;
const CREDIT_CARD_REGEX = /\b(?:\d[ -]*?){13,19}\b/g;
const SSN_REGEX = /\b\d{3}-\d{2}-\d{4}\b/g;
const API_KEY_PREFIX_REGEX =
  /\b(?:sk-|pk_live_|sk_live_|sk_test_|pk_test_|rk_live_|rk_test_)[A-Za-z0-9_-]+/g;

/**
 * Redact PII and secret patterns from a string message.
 * Catches email addresses, phone numbers, JWTs, Bearer/Basic tokens,
 * IPv4 addresses, credit card numbers, SSNs, and common API key prefixes.
 */
export function redactString(input: string): string {
  return input
    .replace(JWT_REGEX, "[TOKEN_REDACTED]")
    .replace(BEARER_REGEX, "Bearer [TOKEN_REDACTED]")
    .replace(BASIC_AUTH_REGEX, "Basic [TOKEN_REDACTED]")
    .replace(API_KEY_PREFIX_REGEX, "[API_KEY_REDACTED]")
    .replace(EMAIL_REGEX, "[EMAIL_REDACTED]")
    .replace(CREDIT_CARD_REGEX, "[CREDIT_CARD_REDACTED]")
    .replace(SSN_REGEX, "[SSN_REDACTED]")
    .replace(INTL_PHONE_REGEX, "[PHONE_REDACTED]")
    .replace(US_PHONE_REGEX, "[PHONE_REDACTED]")
    .replace(IPV4_REGEX, "[IP_REDACTED]");
}

const JSON_SENSITIVE_FIELD_REGEX = new RegExp(
  `"(${[...SENSITIVE_FIELDS, "authorization", "cookie", "clientId", "client_id"]
    .map((field) => field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")})"\\s*:\\s*"(?:[^"\\\\]|\\\\.)*"`,
  "gi",
);

/**
 * Redact sensitive JSON string fields embedded in freeform text, such as the
 * `{"apiKey":"…"}` metadata a plugin worker's logger appends to its lines.
 */
export function redactEmbeddedJsonFields(input: string): string {
  return input.replace(JSON_SENSITIVE_FIELD_REGEX, (_match, field: string) => {
    return `"${field}":"${REDACT_CENSOR}"`;
  });
}

// --- Error serialization ---

const MAX_CAUSE_DEPTH = 3;

interface ErrorFields {
  cause?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  response?: { status?: unknown };
  driverError?: { code?: unknown; constraint?: unknown; table?: unknown };
}

/**
 * pino serializer for error values. Errors carry query parameters, request
 * config and response bodies as own properties, so only the fields listed here
 * are logged. Anything that is not an Error is returned unchanged.
 */
export function serializeError(value: unknown, depth = 0): unknown {
  if (!(value instanceof Error)) return value;
  const error = value as Error & ErrorFields;
  const code = error.code ?? error.driverError?.code;
  const status = error.status ?? error.statusCode ?? error.response?.status;
  const constraint = error.driverError?.constraint;
  const table = error.driverError?.table;
  return {
    type: error.constructor?.name ?? error.name,
    message: redactString(String(error.message)),
    stack: redactString(error.stack ?? ""),
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    ...(typeof constraint === "string" ? { constraint } : {}),
    ...(typeof table === "string" ? { table } : {}),
    ...(typeof status === "number" ? { status } : {}),
    ...(error.cause instanceof Error && depth < MAX_CAUSE_DEPTH
      ? { cause: serializeError(error.cause, depth + 1) }
      : {}),
  };
}
