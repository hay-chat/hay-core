/**
 * Puts the Hay.chat widget on a connected store's storefront.
 *
 * Nuvemshop loads an app's storefront JavaScript from a "script" registered on
 * the partner app (Partner Portal → app → Scripts). Ours is
 * `../storefront/widget-loader.js`, registered as NOT auto installed, because it
 * needs to know which Hay organization the store belongs to. A script like that
 * only loads on a store after the app associates it there:
 * `POST /scripts { script_id, query_params }`. The query params are appended to
 * the script's URL on the storefront, which is where the loader reads them.
 *
 * Only the partner app's own token can associate its script, so this applies to
 * the `oauth` connection mode. The app needs the scripts permission.
 *
 * @see https://tiendanube.github.io/api-documentation/resources/script
 */

/** Query params the loader reads from its own script URL. */
export interface WidgetParams {
  hayOrg: string;
  hayUrl: string;
}

interface StoreScript {
  id: number;
  params?: Record<string, unknown> | null;
}

export interface ScriptsApi {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
}

export type WidgetSyncResult = "created" | "updated" | "unchanged" | "removed" | "absent";

/** The numeric script id from server config, or null when it is unset or not a positive integer. */
export function parseScriptId(value: unknown): number | null {
  const id = Number(typeof value === "string" ? value.trim() : value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The loader's params, or null when this server has no public HTTPS URL a storefront can load. */
export function widgetParams(orgId: string, publicUrl: string | undefined): WidgetParams | null {
  if (!orgId || !publicUrl) return null;
  let base: URL;
  try {
    base = new URL(publicUrl);
  } catch {
    return null;
  }
  if (base.protocol !== "https:" || base.hostname === "localhost") return null;
  return { hayOrg: orgId, hayUrl: base.origin };
}

function sameParams(current: StoreScript["params"], wanted: WidgetParams): boolean {
  return current?.hayOrg === wanted.hayOrg && current?.hayUrl === wanted.hayUrl;
}

/**
 * Make the store's association with the widget script match `wanted`: present
 * with these params, or absent when `wanted` is null. The list is read first, so
 * repeated calls (every worker start) write nothing once the store is in place.
 */
export async function syncStorefrontWidget(
  api: ScriptsApi,
  scriptId: number,
  wanted: WidgetParams | null,
): Promise<WidgetSyncResult> {
  const list = await api.get<{ result?: StoreScript[] }>("/scripts?per_page=200");
  const current = (list?.result ?? []).find((script) => script.id === scriptId);

  if (!wanted) {
    if (!current) return "absent";
    await api.delete(`/scripts/${scriptId}`);
    return "removed";
  }

  // The API takes the params as a JSON string, not an object.
  const body = { script_id: scriptId, query_params: JSON.stringify(wanted) };
  if (!current) {
    await api.post("/scripts", body);
    return "created";
  }
  if (sameParams(current.params, wanted)) return "unchanged";
  await api.put(`/scripts/${scriptId}`, body);
  return "updated";
}

/**
 * Hostnames a store is served from: its Nuvemshop address and any custom
 * domains. Hay allows the chat on these (ctx.storefront.setDomains).
 */
export function storeHostnames(store: {
  original_domain?: string;
  domains?: string[];
  url_with_protocol?: string;
}): string[] {
  const candidates = [store.original_domain, ...(store.domains ?? []), store.url_with_protocol];
  const hostnames = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    try {
      const value = candidate.trim();
      const { hostname } = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
      if (hostname.includes(".")) hostnames.add(hostname.toLowerCase());
    } catch {
      continue;
    }
  }
  return [...hostnames].slice(0, 20);
}
