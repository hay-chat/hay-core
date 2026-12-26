/**
 * Resolve, check, then dial: what both egress proxies do with a host name. The
 * name is resolved once, every address it has must be public, and the tunnel is
 * opened to an address that passed, so a name that answers differently a moment
 * later gains nothing. Only node built-ins: the proxies load no core code.
 */
import dns from "dns";
import net, { type Socket } from "net";
import { isBlockedAddress } from "./address-policy";

export type Lookup = (host: string) => Promise<string[]>;
/** Opens the connection to an address that was already checked. Replaceable in tests. */
export type Connect = (address: string, port: number) => Socket;

const LOOKUP_TIMEOUT_MS = 5_000;

export const systemLookup: Lookup = async (host) => {
  const results = await dns.promises.lookup(host, { all: true, verbatim: true });
  return results.map((result) => result.address);
};

export const directConnect: Connect = (address, port) => net.connect({ host: address, port });

/** `detail` is for the proxy's own log; the client is only told `denied`. */
export type CheckedAddress = { address: string } | { denied: string; detail?: string };

/** The address to dial for `name`, or why it is refused. */
export async function resolvePublicAddress(name: string, lookup: Lookup): Promise<CheckedAddress> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("name lookup timed out")), LOOKUP_TIMEOUT_MS);
  });
  let addresses: string[];
  try {
    addresses = await Promise.race([lookup(name), expired]);
  } catch {
    return { denied: "name did not resolve" };
  } finally {
    clearTimeout(timer);
  }
  if (addresses.length === 0) return { denied: "name did not resolve" };
  const internal = addresses.find(isBlockedAddress);
  if (internal) return { denied: "resolves to a non-public address", detail: internal };
  return { address: addresses[0] };
}

export interface TunnelLimits {
  idleTimeoutMs: number;
  maxDurationMs: number;
}

/**
 * Answer a CONNECT request by joining `client` to `upstream`, which is still
 * connecting. Either side closing, going idle or the tunnel outliving
 * `maxDurationMs` closes both.
 */
export function openTunnel(
  client: Socket,
  head: Buffer,
  upstream: Socket,
  limits: TunnelLimits,
): void {
  const closeOnce = (): void => {
    clearTimeout(lifetime);
    upstream.destroy();
    client.destroy();
  };
  const lifetime = setTimeout(closeOnce, limits.maxDurationMs).unref();
  upstream.once("connect", () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", closeOnce);
  upstream.on("close", closeOnce);
  client.on("close", closeOnce);
  for (const socket of [upstream, client]) socket.setTimeout(limits.idleTimeoutMs, closeOnce);
}
