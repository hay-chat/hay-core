/**
 * Where a VTEX account's APIs live.
 *
 * VTEX serves its REST APIs at `https://{accountName}.{environment}.com.br`,
 * environment `vtexcommercestable` (developers.vtex.com, every API reference's
 * server variables). VTEX IO accounts answer the same paths at
 * `https://{accountName}.myvtex.com`. The manifest's network.egress allows
 * exactly these two hosts for the configured account name.
 */

export const ENVIRONMENTS = ["vtexcommercestable", "myvtex"] as const;
export type VtexEnvironment = (typeof ENVIRONMENTS)[number];

const ACCOUNT_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The bare account name, or an error message for the merchant. Accepts what
 * they are likely to paste ("MyStore", "mystore.myvtex.com",
 * "https://mystore.vtexcommercestable.com.br/admin") only to tell them what to
 * enter instead, because the egress allow-list is built from the raw value.
 */
export function checkAccountName(
  value: string | undefined,
): { account: string } | { error: string } {
  const raw = (value ?? "").trim();
  if (!raw) return { error: "Enter your VTEX account name." };
  if (ACCOUNT_PATTERN.test(raw)) return { account: raw };
  const host = raw
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split(/[/:?#]/)[0];
  const label = host.split(".")[0];
  const hint = ACCOUNT_PATTERN.test(label) ? ` Enter only "${label}".` : "";
  return {
    error:
      "The account name is only the first part of your store's VTEX address, in lower case " +
      `(e.g. "mystore" for mystore.myvtex.com).${hint}`,
  };
}

export function vtexBaseUrl(account: string, environment: string | undefined): string {
  return environment === "myvtex"
    ? `https://${account}.myvtex.com`
    : `https://${account}.vtexcommercestable.com.br`;
}
