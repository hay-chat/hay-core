/**
 * Which destinations a plugin worker may reach through the egress proxy.
 *
 * A plugin declares them in package.json under `hay-plugin.network.egress`:
 * - "api.example.com"            host on port 443
 * - "api.example.com:8443"       host and port
 * - "*.example.com"              any subdomain of example.com
 * - { "fromConfig": "baseUrl" }  the host in the organization's config value
 *                                (bare host, host:port or a full URL)
 * - { "fromConfig": "subdomain", "suffix": ".zendesk.com" }
 *                                as above; a bare label gets the suffix, and a
 *                                dotted value must already end with it
 *
 * Core turns the declaration into concrete "host:port" rules when it starts a
 * worker; the proxy only ever sees rules. Pure functions: this file is used by
 * both core and the proxy.
 */
import { isIP } from "net";

export type EgressEntry = string | { fromConfig: string; suffix?: string };

const HOST_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export interface AllowRule {
  /** Exact host, or the parent domain when `wildcard` is set. */
  host: string;
  wildcard: boolean;
  port: number;
}

/** A last label that is a number ("127.1", "0x7f.1") makes URL parsers read the host as an IPv4 address. */
const NUMERIC_LABEL = /^(\d+|0x[0-9a-f]*)$/;

/** Whether `host` is a lower-case DNS name: no IP literal and no numeric ending a resolver might read as an address. */
export function validHost(host: string): boolean {
  if (host.length > 253 || !HOST_PATTERN.test(host) || isIP(host) !== 0) return false;
  const labels = host.split(".");
  return !NUMERIC_LABEL.test(labels[labels.length - 1]);
}

/** Parse a "host", "host:port" or "*.parent[:port]" rule. Null when malformed. */
export function parseAllowRule(text: string): AllowRule | null {
  const match = /^(\*\.)?([^:]+)(?::(\d{1,5}))?$/.exec(text.trim().toLowerCase());
  if (!match) return null;
  const port = match[3] ? Number(match[3]) : 443;
  if (port < 1 || port > 65535 || !validHost(match[2])) return null;
  return { host: match[2], wildcard: Boolean(match[1]), port };
}

function formatRule(rule: AllowRule): string {
  return `${rule.wildcard ? "*." : ""}${rule.host}:${rule.port}`;
}

/**
 * The host and port in a config value, or null if it isn't a usable public
 * host name. IP addresses are refused here and again by the proxy.
 */
export function hostFromConfigValue(
  value: unknown,
  suffix?: string,
): { host: string; port: number } | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim().toLowerCase();
  let host: string;
  let port: number | null;
  let scheme: string;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    scheme = url.protocol.slice(0, -1);
    host = url.hostname;
    port = url.port ? Number(url.port) : null;
  } catch {
    return null;
  }
  if (suffix) {
    if (LABEL_PATTERN.test(host)) host = `${host}${suffix}`;
    else if (!host.endsWith(suffix.toLowerCase())) return null;
  }
  if (!validHost(host)) return null;
  return { host, port: port ?? (scheme === "http" ? 80 : 443) };
}

/**
 * The `fromConfig` keys whose value is set but is not a usable public host for
 * any of the entries reading it.
 */
export function invalidEgressConfigKeys(
  entries: readonly EgressEntry[] | undefined,
  config: Record<string, unknown>,
): string[] {
  const usable = new Map<string, boolean>();
  for (const entry of entries ?? []) {
    if (typeof entry === "string") continue;
    const value = config[entry.fromConfig];
    if (typeof value !== "string" || !value) continue;
    const accepted = hostFromConfigValue(value, entry.suffix) !== null;
    usable.set(entry.fromConfig, accepted || usable.get(entry.fromConfig) === true);
  }
  return [...usable].filter(([, accepted]) => !accepted).map(([key]) => key);
}

/**
 * Concrete rules for one worker. `config` is the organization's resolved
 * config; an entry whose config value is missing or unusable adds nothing.
 */
export function resolveEgressAllow(
  entries: readonly EgressEntry[] | undefined,
  config: Record<string, unknown>,
): string[] {
  const rules: string[] = [];
  for (const entry of entries ?? []) {
    if (typeof entry === "string") {
      const rule = parseAllowRule(entry);
      if (rule) rules.push(formatRule(rule));
      continue;
    }
    const target = hostFromConfigValue(config[entry.fromConfig], entry.suffix);
    if (target) rules.push(`${target.host}:${target.port}`);
  }
  return [...new Set(rules)];
}

/** Whether `host:port` matches one of the rules. `host` is lower-cased by the caller. */
export function isAllowed(rules: readonly AllowRule[], host: string, port: number): boolean {
  return rules.some((rule) => {
    if (rule.port !== port) return false;
    if (!rule.wildcard) return host === rule.host;
    return host.endsWith(`.${rule.host}`);
  });
}
