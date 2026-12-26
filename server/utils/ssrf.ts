import dns from "dns/promises";
import type { LookupAddress } from "dns";
import http from "http";
import https from "https";
import net, { type LookupFunction } from "net";
import { isBlockedAddress } from "./address-policy";
import { Agent, fetch as undiciFetch } from "undici";

/**
 * Outbound requests to URLs supplied by tenants, plugins or remote servers
 * must only reach public internet addresses.
 *
 * - `validateUrlForSSRF` checks a URL up front (scheme + every resolved address).
 * - `ssrfSafeLookup` re-resolves and re-checks at connect time, so the socket is
 *   pinned to an address that passed the check (no DNS-rebinding window).
 * - `safeFetch` / `ssrfSafeHttpAgent` / `ssrfSafeHttpsAgent` wire both together
 *   for `fetch` and axios callers.
 */

export { isBlockedAddress };

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

/** Strip the brackets URL.hostname keeps around IPv6 literals. */
function bareHost(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/**
 * Resolve `hostname` and return its addresses, failing closed: resolution
 * errors, empty answers and any non-public address all throw.
 */
export async function resolvePublicAddresses(
  hostname: string,
  family?: number,
): Promise<LookupAddress[]> {
  const host = bareHost(hostname);
  let addresses: LookupAddress[];
  const literal = net.isIP(host);
  if (literal) {
    addresses = [{ address: host, family: literal }];
  } else {
    try {
      addresses = await dns.lookup(host, {
        all: true,
        family: family === 4 || family === 6 ? family : 0,
      });
    } catch {
      throw new SsrfBlockedError(`Blocked request: could not resolve host ${host}`);
    }
  }
  if (addresses.length === 0) {
    throw new SsrfBlockedError(`Blocked request: could not resolve host ${host}`);
  }
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      throw new SsrfBlockedError(`Blocked request to private/internal IP: ${host} (${address})`);
    }
  }
  return addresses;
}

/**
 * Validate a URL is safe to fetch: http(s) only, and every address the host
 * resolves to is public. Pair with `safeFetch` / the safe agents so the
 * connection itself is pinned to a checked address.
 */
export async function validateUrlForSSRF(url: string | URL): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SsrfBlockedError("Blocked request: invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(`Blocked request to disallowed protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError("Blocked request: URLs with credentials are not allowed");
  }
  await resolvePublicAddresses(parsed.hostname);
}

/**
 * `lookup` for net/tls sockets that only ever hands back checked public
 * addresses. Node skips `lookup` for IP-literal hosts, which is why callers
 * still run `validateUrlForSSRF` first.
 */
export const ssrfSafeLookup: LookupFunction = (hostname, options, callback) => {
  resolvePublicAddresses(hostname, options.family as number | undefined).then(
    (addresses) => {
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    },
    (error: NodeJS.ErrnoException) => callback(error, "", 0),
  );
};

/** For axios / node:http callers: `{ httpAgent: ssrfSafeHttpAgent, httpsAgent: ssrfSafeHttpsAgent, proxy: false }`. */
export const ssrfSafeHttpAgent = new http.Agent({ lookup: ssrfSafeLookup });
export const ssrfSafeHttpsAgent = new https.Agent({ lookup: ssrfSafeLookup });

const ssrfSafeDispatcher = new Agent({ connect: { lookup: ssrfSafeLookup } });

/**
 * Sends a request through `ssrfSafeDispatcher`, never following redirects.
 * Uses undici's own fetch: Node's built-in fetch rejects a dispatcher from the
 * undici package once their handler APIs diverge (undici 8 vs Node 22).
 */
function pinnedFetch(url: string | URL, init: RequestInit): Promise<Response> {
  return undiciFetch(url, {
    ...(init as Parameters<typeof undiciFetch>[1]),
    redirect: "manual",
    dispatcher: ssrfSafeDispatcher,
  }) as unknown as Promise<Response>;
}

/**
 * `fetch` drop-in for SDK clients whose base URL comes from a tenant. Same
 * guarantees as `safeFetch` (checked on every request, pinned connection, no
 * redirects); the SDK owns the timeout.
 */
export const ssrfPinnedFetch: typeof fetch = async (input, init) => {
  if (input instanceof Request) {
    const { url, method, headers, body, signal } = input;
    await validateUrlForSSRF(url);
    return pinnedFetch(url, {
      method,
      headers,
      body,
      signal,
      duplex: "half",
      ...init,
    } as RequestInit);
  }
  await validateUrlForSSRF(input);
  return pinnedFetch(input, init ?? {});
};

export type SafeFetchInit = RequestInit & { timeoutMs: number };

/**
 * `fetch` for untrusted URLs: validated up front, connection pinned to a
 * checked address, redirects never followed (a 3xx is returned as-is), and
 * always bounded by a timeout.
 */
export async function safeFetch(url: string | URL, init: SafeFetchInit): Promise<Response> {
  const { timeoutMs, signal, ...rest } = init;
  await validateUrlForSSRF(url);
  const timeout = AbortSignal.timeout(timeoutMs);
  return pinnedFetch(url, {
    ...rest,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

/**
 * Reads a response body from an untrusted server, holding at most `maxBytes`
 * (counted after decompression). Throws, and cancels the stream, past that.
 */
export async function readBodyCapped(response: Response, maxBytes: number): Promise<Buffer> {
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
    await response.body?.cancel();
    throw new Error("Response is too large");
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Response is too large");
    }
    chunks.push(value);
  }
}
