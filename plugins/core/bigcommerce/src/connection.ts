/**
 * BigCommerce connection: read the store hash and token from config, and check
 * them against the API before the MCP server starts.
 *
 * @see https://docs.bigcommerce.com/docs/start/authentication/api-accounts
 * @see https://docs.bigcommerce.com/developer/api-reference/rest/admin/management/store-information/v2/get-store-information
 */

const API_HOST = "https://api.bigcommerce.com";

/** BigCommerce store hashes are short lowercase alphanumeric ids (e.g. "abc123xyz0"). */
const STORE_HASH_RE = /^[a-z0-9]{3,32}$/;
const TIMEOUT_MS = 15_000;

export interface BigCommerceCredentials {
  storeHash: string;
  accessToken: string;
}

/**
 * Accept "abc123", " ABC123 ", "stores/abc123", an API path
 * (https://api.bigcommerce.com/stores/abc123/v3/) or the control panel host
 * (store-abc123.mybigcommerce.com). Returns undefined unless the result is a
 * plain store hash: it goes into the request path, so nothing else may pass.
 */
export function normalizeStoreHash(raw: string | undefined): string | undefined {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return undefined;
  const fromPath = /(?:^|\/)stores\/([^/?#]+)/.exec(value);
  const fromHost = /store-([a-z0-9]+)\.mybigcommerce\.com/.exec(value);
  const candidate = fromPath?.[1] ?? fromHost?.[1] ?? value;
  return STORE_HASH_RE.test(candidate) ? candidate : undefined;
}

export function readCredentials(config: {
  getOptional: <T = unknown>(key: string) => T | undefined;
}): BigCommerceCredentials | null {
  const storeHash = normalizeStoreHash(config.getOptional<string>("storeHash"));
  const accessToken = config.getOptional<string>("accessToken")?.trim();
  if (!storeHash || !accessToken) return null;
  return { storeHash, accessToken };
}

/** Thrown with a message the merchant can act on. */
export class BigCommerceSetupError extends Error {}

interface ScopeCheck {
  path: string;
  scope: string;
}

/** One read per area the tools need; a 403 names the scope to add. */
const SCOPE_CHECKS: ScopeCheck[] = [
  { path: "/v2/orders?limit=1", scope: "Orders (modify)" },
  { path: "/v3/customers?limit=1", scope: "Customers (read-only)" },
  { path: "/v3/catalog/products?limit=1", scope: "Products (read-only)" },
];

async function get(creds: BigCommerceCredentials, path: string): Promise<Response> {
  return fetch(`${API_HOST}/stores/${creds.storeHash}${path}`, {
    method: "GET",
    headers: { "X-Auth-Token": creds.accessToken, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

export async function validate(creds: BigCommerceCredentials): Promise<string | undefined> {
  // 1. Token and store hash: GET /v2/store (Information & Settings read-only).
  const store = await get(creds, "/v2/store");
  if (store.status === 401) {
    throw new BigCommerceSetupError(
      "BigCommerce rejected the access token. Copy it again from the store-level API account " +
        "(it is shown only once, when the account is created; create a new account if you lost it).",
    );
  }
  if (store.status === 404) {
    throw new BigCommerceSetupError(
      `No BigCommerce store with the hash "${creds.storeHash}". Copy the store hash from the ` +
        "API path shown with the API account (https://api.bigcommerce.com/stores/<store hash>/v3/).",
    );
  }
  if (store.status === 403) {
    throw new BigCommerceSetupError(
      "This API account cannot read the store information. Give it the Information & Settings " +
        "(read-only) scope, or check that the token belongs to this store hash.",
    );
  }
  if (!store.ok) {
    throw new BigCommerceSetupError(
      `BigCommerce answered HTTP ${store.status} when checking the store.`,
    );
  }
  const info = (await store.json()) as { name?: string };

  // 2. The scopes the tools use. Write access cannot be checked without writing.
  const results = await Promise.all(SCOPE_CHECKS.map((check) => get(creds, check.path)));
  const missing = SCOPE_CHECKS.filter((_, i) => results[i].status === 403).map((c) => c.scope);
  if (missing.length) {
    throw new BigCommerceSetupError(
      `This API account is missing scopes: ${missing.join(", ")}. Scopes cannot be changed on ` +
        "an existing account: create a new store-level API account with them.",
    );
  }
  const failed = results.find((r) => !r.ok && r.status !== 403);
  if (failed) {
    throw new BigCommerceSetupError(
      `BigCommerce answered HTTP ${failed.status} when checking the API account's access.`,
    );
  }
  return info.name;
}
