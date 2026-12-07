/**
 * Bitrix24 inbound webhook URLs.
 *
 * A webhook URL is the portal address, `/rest`, the id of the employee who
 * created it and its secret code, e.g.
 *   https://acme.bitrix24.com.br/rest/1/abc123xyz/
 * (https://apidocs.bitrix24.com/local-integrations/local-webhooks.html).
 * Whoever holds it can act as that employee, so it is a secret: it is stored
 * encrypted, never logged, and redacted from any message shown to anyone.
 */

export interface Bitrix24Webhook {
  /** `https://<portal>/rest/<userId>/<code>`, no trailing slash: the REST base for every call. */
  baseUrl: string;
  /** Portal host name, e.g. `acme.bitrix24.com.br` or a self-hosted `crm.example.com`. */
  host: string;
  /** Id of the employee the webhook acts as. */
  userId: string;
}

// "/rest/<userId>/<code>", optionally after a path prefix (self-hosted portals in a
// sub-folder) and with REST 3.0's "/api" segment, followed by an optional method name.
const PATH_PATTERN = /^(.*?\/rest)(?:\/api)?\/(\d+)\/([A-Za-z0-9_]+)(?:\/[^/]*)?\/?$/;

/**
 * Parse what the customer pasted (with or without a trailing method such as
 * `profile.json`). Returns null when it is not a webhook URL. Only HTTPS is
 * accepted: the URL carries the secret.
 */
export function parseWebhookUrl(raw: string | undefined | null): Bitrix24Webhook | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const text = raw.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return null;
  const match = PATH_PATTERN.exec(url.pathname);
  if (!match) return null;
  const [, prefix, userId, code] = match;
  return {
    baseUrl: `${url.origin}${prefix}/${userId}/${code}`,
    host: url.hostname.toLowerCase(),
    userId,
  };
}

/**
 * Replace the webhook URL, and its secret code on its own, wherever they appear
 * in `text`. Use on every message that may carry a request URL (fetch errors do).
 */
export function redactWebhook(text: string, raw: string | undefined | null): string {
  if (!raw) return text;
  const secrets = new Set<string>([raw.trim()]);
  const parsed = parseWebhookUrl(raw);
  if (parsed) {
    secrets.add(parsed.baseUrl);
    const code = parsed.baseUrl.split("/").pop();
    if (code) secrets.add(code);
  }
  let out = text;
  // Longest first, so the full URL is replaced before its code inside it.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}
