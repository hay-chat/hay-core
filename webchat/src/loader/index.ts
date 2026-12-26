// widget.js: the small script every page loads. It paints the button, checks
// the widget settings and loads the chat chunk when it is needed (see boot.ts).
// Served with a short cache; the chunk it points to is hashed and immutable.
import type { HayChatConfig } from "@/types";
import { boot, type ChatModule } from "./boot";
import { configBlock, loaderScriptUrl, resolveBaseUrl } from "./scriptUrl";

// No default position: the settings' position applies unless the page sets one.
const defaultConfig: HayChatConfig = {
  organizationId: "",
  baseUrl: "",
  showGreeting: true,
};

const config: HayChatConfig = {
  ...defaultConfig,
  ...(window.HayChat?.config ?? configBlock(document)),
};

// currentScript is only set while this script runs, so read it now.
const scriptUrl = loaderScriptUrl(document);
config.baseUrl = resolveBaseUrl(config.baseUrl, scriptUrl);

if (!config.baseUrl) {
  console.error("[Hay Webchat] baseUrl is required in config");
} else {
  // The chunk sits next to widget.js.
  const chatUrl = new URL(__HAY_CHAT_ENTRY__, scriptUrl ?? `${config.baseUrl}/v1/webchat/widget.js`)
    .href;
  const start = () => boot(config, () => import(/* @vite-ignore */ chatUrl) as Promise<ChatModule>);

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
}
