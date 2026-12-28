// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, onMounted, ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { mountWithStubs, route, router, stubNuxtGlobals } from "./component-harness";

const generate = vi.hoisted(() => vi.fn());
vi.mock("@/stores/auth", () => ({ useAuthStore: () => ({ isAuthenticated: true }) }));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ user: { email: "me@app.test" } }) }));
vi.mock("@/utils/api", () => ({
  Hay: { auth: { generateConnectAuthCode: { mutate: generate } } },
}));

const redirectUri = "https://shop.example/callback";

describe("account connection consent", () => {
  beforeEach(() => {
    stubNuxtGlobals();
    vi.stubGlobal("ref", ref);
    vi.stubGlobal("computed", computed);
    vi.stubGlobal("onMounted", onMounted);
    router.push.mockClear();
    // Left pending so the page does not navigate away.
    generate.mockReset().mockReturnValue(new Promise(() => {}));
  });

  async function open(query: Record<string, string>) {
    route.query = query;
    const { default: Page } = await import("../pages/connect/authorize.vue");
    const wrapper = mountWithStubs(Page);
    await flushPromises();
    const click = async (label: string) => {
      await wrapper
        .findAll("button")
        .find((b) => b.text() === label)
        ?.trigger("click");
    };
    return { wrapper, click };
  }

  it("shows the destination and account, and waits for Allow", async () => {
    const { wrapper, click } = await open({ redirect_uri: redirectUri, state: "s1" });
    expect(generate).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("shop.example");
    expect(wrapper.text()).toContain("me@app.test");

    await click("Allow");
    expect(generate).toHaveBeenCalledExactlyOnceWith({ redirectUri, state: "s1" });
  });

  it("goes home on Cancel without connecting", async () => {
    const { click } = await open({ redirect_uri: redirectUri });
    await click("Cancel");
    expect(router.push).toHaveBeenCalledWith("/");
    expect(generate).not.toHaveBeenCalled();
  });

  it("shows an error for a redirect target that is not a web address", async () => {
    const { wrapper } = await open({ redirect_uri: "not a url" });
    expect(wrapper.text()).toContain("Connection failed");
    expect(wrapper.text()).not.toContain("Allow");
    expect(generate).not.toHaveBeenCalled();
  });
});
