/**
 * Which Kommo account the tools call, and with which token.
 *
 * Every Kommo account has its own host, `https://<subdomain>.kommo.com`, and
 * every API request must go there, not to www.kommo.com. The merchant connects
 * with a long-lived token from a private integration in their own account: no
 * partner approval, valid for 1 day to 5 years, sent as `Authorization: Bearer`.
 *
 * @see https://developers.kommo.com/docs/long-lived-token
 * @see https://developers.kommo.com/docs/limitations
 */

interface ConfigReader {
  getOptional: <T = unknown>(key: string) => T | undefined;
}

export interface Connection {
  baseUrl: string;
  token: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * `https://<subdomain>.kommo.com` from what the merchant typed: "acme",
 * "acme.kommo.com", "https://acme.kommo.com/leads/". Null for anything that is
 * not a single kommo.com subdomain (the egress rule allows nothing else).
 */
export function apiBaseUrl(raw: unknown): string | null {
  const value = text(raw).toLowerCase();
  if (!value) return null;
  const withHost = /^[a-z0-9-]+$/.test(value) ? `${value}.kommo.com` : value;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//.test(withHost) ? withHost : `https://${withHost}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port) return null;
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.kommo\.com$/.test(url.hostname)) return null;
  if (url.hostname === "www.kommo.com") return null;
  return `https://${url.hostname}`;
}

/** The token without the "Bearer " prefix people sometimes copy with it. */
function token(value: unknown): string {
  return text(value).replace(/^Bearer\s+/i, "");
}

/** The connection the tools use, or a sentence saying what is missing. */
export function readConnection(config: ConfigReader): Connection | { missing: string } {
  const baseUrl = apiBaseUrl(config.getOptional("subdomain"));
  if (!baseUrl) {
    return {
      missing:
        "The Kommo subdomain is required: the part before .kommo.com in your Kommo address " +
        "(for example acme for acme.kommo.com).",
    };
  }
  const accessToken = token(config.getOptional("accessToken"));
  if (!accessToken) return { missing: "The Kommo long-lived token is required." };
  return { baseUrl, token: accessToken };
}
