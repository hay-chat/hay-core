/**
 * The one definition of "not a public internet address", shared by the SSRF
 * guard and both egress proxies. Only `net`: the proxies load no core code.
 */
import net from "net";

const BLOCKED_RANGES = new net.BlockList();

// IPv4 special-purpose ranges (RFC 6890 and successors) — none are publicly routable.
for (const [prefix, bits] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local / cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
] as const) {
  BLOCKED_RANGES.addSubnet(prefix, bits, "ipv4");
}

// IPv6: only global unicast (2000::/3) is reachable; within it, block the
// special-purpose blocks. Everything else (::, ::1, fc00::/7, fe80::/10,
// ff00::/8, IPv4-mapped ::ffff:0:0/96, NAT64 64:ff9b::/96, ...) is outside 2000::/3.
const IPV6_GLOBAL_UNICAST = new net.BlockList();
IPV6_GLOBAL_UNICAST.addSubnet("2000::", 3, "ipv6");
for (const [prefix, bits] of [
  ["2001::", 23], // IETF protocol assignments (incl. Teredo)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (embeds an arbitrary IPv4 address)
  ["3fff::", 20], // documentation
] as const) {
  BLOCKED_RANGES.addSubnet(prefix, bits, "ipv6");
}

/**
 * True unless `ip` is a publicly routable unicast address. Anything that is not
 * a valid IP literal counts as blocked.
 */
export function isBlockedAddress(rawIp: string): boolean {
  const ip = rawIp.startsWith("[") && rawIp.endsWith("]") ? rawIp.slice(1, -1) : rawIp;
  const family = net.isIP(ip);
  if (family === 4) return BLOCKED_RANGES.check(ip, "ipv4");
  if (family === 6) {
    return !IPV6_GLOBAL_UNICAST.check(ip, "ipv6") || BLOCKED_RANGES.check(ip, "ipv6");
  }
  return true;
}
