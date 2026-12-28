// What the loader reads from the host page. Markup can shadow document
// properties and reuse ids, so each element's type is checked before use.
import type { HayChatConfig } from "@/types";

/** URL widget.js was loaded from, or null when the page does not say. */
export function loaderScriptUrl(doc: Document): string | null {
  const script = doc.currentScript;
  return script instanceof HTMLScriptElement && script.src ? script.src : null;
}

/**
 * The dashboard's live preview hands its config as a JSON data block: its frame
 * inherits the dashboard's CSP, which runs no inline script.
 */
export function configBlock(doc: Document): HayChatConfig | undefined {
  const element = doc.getElementById("hay-chat-config");
  if (!(element instanceof HTMLScriptElement) || element.type !== "application/json") {
    return undefined;
  }
  try {
    return JSON.parse(element.textContent ?? "") as HayChatConfig;
  } catch {
    console.error("[Hay Webchat] #hay-chat-config is not valid JSON");
    return undefined;
  }
}

/** The configured API address, else the origin that served widget.js. */
export function resolveBaseUrl(baseUrl: string, scriptUrl: string | null): string {
  if (baseUrl) return baseUrl;
  return scriptUrl ? new URL(scriptUrl).origin : "";
}
