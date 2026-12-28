import { describe, expect, it, vi } from "vitest";

// Nuxt auto-imports the composable and plugin rely on.
const client = { identify: vi.fn(), group: vi.fn(), reset: vi.fn() };
vi.stubGlobal("useNuxtApp", () => ({ $posthog: client }));
vi.stubGlobal("defineNuxtPlugin", (setup: unknown) => setup);

const { useTelemetry } = await import("../composables/useTelemetry");
const { posthogOptions, pageviewUrl } = await import("../plugins/posthog.client");

describe("telemetry privacy", () => {
  it("identifies users by id only", () => {
    useTelemetry().identify({ id: "user-1" });
    expect(client.identify).toHaveBeenCalledWith("user-1");
  });

  it("masks element text and attributes in autocapture and text in replays", () => {
    expect(posthogOptions).toMatchObject({
      mask_all_text: true,
      mask_all_element_attributes: true,
      session_recording: { maskAllInputs: true, maskTextSelector: "*" },
    });
  });

  it("drops the query string and hash from pageview URLs", () => {
    expect(pageviewUrl("https://app.test", "/reset-password")).toBe(
      "https://app.test/reset-password",
    );
  });

  it("strips query strings and hashes from every URL property before sending", () => {
    const before = posthogOptions.before_send;
    expect(before).toBeTypeOf("function");
    if (typeof before !== "function") return;

    const event = before({
      uuid: "1",
      event: "$autocapture",
      properties: {
        $current_url: "https://app.test/answer-question?token=abc#h",
        $session_entry_url: "https://app.test/reset-password?token=abc",
        $referrer: "$direct",
        other: "kept?as-is",
      },
      $set_once: { $initial_current_url: "https://app.test/verify-email?token=abc" },
    });

    expect(event?.properties).toEqual({
      $current_url: "https://app.test/answer-question",
      $session_entry_url: "https://app.test/reset-password",
      $referrer: "$direct",
      other: "kept?as-is",
    });
    expect(event?.$set_once).toEqual({ $initial_current_url: "https://app.test/verify-email" });
  });
});
