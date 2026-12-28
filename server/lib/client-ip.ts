import type { IncomingHttpHeaders } from "http";
import { isIPv6 } from "net";
import { config } from "@server/config/env";

/**
 * Client IP for a request, with the same semantics as Express `req.ip` under
 * `trust proxy = <hops>`: the X-Forwarded-For chain plus the socket peer is
 * read from the right, skipping `trustedHops` addresses added by our own
 * reverse proxies. Entries further left were supplied by the client and are
 * never trusted, so a client cannot choose its own IP.
 *
 * Works without an Express request (WebSocket upgrades) and is kept in step
 * with `app.set("trust proxy", config.server.trustProxy)` in main.ts.
 */
export function getClientIp(
  headers: IncomingHttpHeaders,
  remoteAddress?: string,
  trustedHops: number = config.server.trustProxy,
): string {
  const forwardedFor = headers["x-forwarded-for"];
  const forwarded = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : (forwardedFor ?? ""))
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  const chain = [...forwarded, remoteAddress].filter((entry): entry is string => !!entry);
  if (chain.length === 0) {
    return "Unknown";
  }
  return chain[Math.max(0, chain.length - 1 - trustedHops)];
}

/** The eight 16-bit groups of an IPv6 address. */
function ipv6Groups(ip: string): number[] {
  // The URL parser rewrites any spelling into one form: hex groups only, no zone.
  const canonical = new URL(`http://[${ip.split("%")[0]}]`).hostname.slice(1, -1);
  const [head = "", tail = ""] = canonical.split("::");
  const parse = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const left = parse(head);
  const right = parse(tail);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * The form of a client address to key rate limit counters on. One IPv6
 * customer usually holds a whole /64, so those addresses share a counter.
 * Records and logs keep the full address.
 */
export function rateLimitIp(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const groups = ipv6Groups(ip);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}
