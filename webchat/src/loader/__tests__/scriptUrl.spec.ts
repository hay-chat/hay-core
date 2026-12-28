import { afterEach, describe, expect, it, vi } from "vitest";
import { configBlock, loaderScriptUrl, resolveBaseUrl } from "../scriptUrl";

describe("loader page inputs", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  function currentScript(value: unknown) {
    vi.spyOn(document, "currentScript", "get").mockReturnValue(value as HTMLScriptElement);
  }

  it("takes the script URL from a real script element", () => {
    const script = document.createElement("script");
    script.src = "https://api.example/v1/webchat/widget.js";
    currentScript(script);
    expect(loaderScriptUrl(document)).toBe("https://api.example/v1/webchat/widget.js");
  });

  it("ignores anything else exposed as currentScript", () => {
    const image = document.createElement("img");
    image.name = "currentScript";
    image.src = "https://other.example/";
    currentScript(image);
    expect(loaderScriptUrl(document)).toBeNull();
  });

  it("reads config only from a JSON data block", () => {
    document.body.innerHTML = `<div id="hay-chat-config">{"baseUrl":"https://other.example"}</div>`;
    expect(configBlock(document)).toBeUndefined();

    document.body.innerHTML = `<script type="application/json" id="hay-chat-config">{"organizationId":"o1"}</script>`;
    expect(configBlock(document)).toEqual({ organizationId: "o1" });
  });

  it("falls back to the origin widget.js was served from", () => {
    expect(resolveBaseUrl("", "https://api.example/v1/webchat/widget.js")).toBe(
      "https://api.example",
    );
    expect(resolveBaseUrl("https://own.example", "https://cdn.example/widget.js")).toBe(
      "https://own.example",
    );
    expect(resolveBaseUrl("", null)).toBe("");
  });
});
