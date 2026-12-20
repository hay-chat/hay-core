import { createLogger } from "@server/lib/logger";
import { conversationSecretService } from "./conversation-secret.service";

/**
 * Private context (HAY-252): values the page hands the widget with
 * `HayChat.addPrivateContext({ bearerToken })`, usable by plugins through
 * `x-hay-private-context` and never shown to the AI. They never fill an
 * `x-hay-secret` property, which only the customer's server can set.
 *
 * Being present is not proof of identity. Any visitor can send any value, so a
 * plugin must pass it on to the customer's API, which validates it (a signed
 * bearer token). A plain value such as a user id must never be trusted.
 */

const logger = createLogger("private-context");

/** Same bounds as `conversations.addSecrets`. */
export const MAX_SECRETS = 32;
export const MAX_SECRET_KEY_LENGTH = 128;
export const MAX_SECRET_VALUE_LENGTH = 8192;

/** Values shorter than this are not redacted from tool results (see createSecretRedactor). */
export const MIN_REDACTED_SECRET_LENGTH = 8;

const REDACTED = "[redacted]";
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Keep the entries that are string keys with non-empty string values within
 * the bounds, drop everything else. Never throws: bad input yields `{}`.
 */
export function sanitizePrivateContext(input: unknown): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return clean;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (Object.keys(clean).length >= MAX_SECRETS) break;
    if (key.length < 1 || key.length > MAX_SECRET_KEY_LENGTH || UNSAFE_KEYS.has(key)) continue;
    if (typeof value !== "string" || value.length === 0 || value.length > MAX_SECRET_VALUE_LENGTH) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

/**
 * Store what the visitor's page sent, before the message that starts the AI's
 * turn is added. A storage failure must not lose the visitor's message, so it
 * is logged (never with a value) and the send goes on.
 */
export async function rememberPrivateContext(
  conversationId: string,
  input: unknown,
): Promise<void> {
  const incoming = sanitizePrivateContext(input);
  if (Object.keys(incoming).length === 0) return;
  try {
    await conversationSecretService.mergeVisitorSecrets(conversationId, incoming, MAX_SECRETS);
  } catch (err) {
    logger.warn(
      { conversationId, errorName: err instanceof Error ? err.name : "Error" },
      "Could not store private context",
    );
  }
}

function variantsOf(value: string): string[] {
  const forms = new Set([value]);
  // The same text inside a JSON string, and inside a URL.
  const json = JSON.stringify(value).slice(1, -1);
  forms.add(json);
  // Some encoders (PHP's json_encode) also escape the slash.
  forms.add(json.replace(/\//g, "\\/"));
  const urlEncoded = encodeURIComponent(value);
  forms.add(urlEncoded);
  forms.add(urlEncoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()));
  // Inside HTML or XML text.
  forms.add(
    value
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;"),
  );
  // The whole value encoded on its own.
  const bytes = Buffer.from(value, "utf8");
  forms.add(bytes.toString("base64"));
  forms.add(bytes.toString("base64url"));
  return [...forms].filter((form) => form.length >= MIN_REDACTED_SECRET_LENGTH);
}

/**
 * Build a function that replaces exact occurrences of the injected secret
 * values (plain, JSON-escaped, URL-encoded, HTML-escaped and base64 forms) in any string inside a
 * value: strings, arrays and objects, to any depth. Values under
 * MIN_REDACTED_SECRET_LENGTH characters are left alone so ordinary text is not
 * mangled. Partial or otherwise transformed copies are not detected.
 */
export function createSecretRedactor(secretValues: string[]): <T>(value: T) => T {
  const needles = [...new Set(secretValues.flatMap(variantsOf))].sort(
    (a, b) => b.length - a.length,
  );
  if (needles.length === 0) return (value) => value;

  const redactString = (text: string): string => {
    let out = text;
    for (const needle of needles) {
      if (out.includes(needle)) out = out.split(needle).join(REDACTED);
    }
    return out;
  };

  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") return redactString(value);
    if (value === null || typeof value !== "object") return value;
    // Too deep to walk: drop it rather than let an unchecked copy through.
    if (depth > 20) return REDACTED;
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[redactString(key)] = walk(inner, depth + 1);
    }
    return out;
  };

  return <T>(value: T): T => walk(value, 0) as T;
}
