// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onMounted, ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { stubNuxtGlobals, uiStubs } from "./component-harness";

const decline = vi.hoisted(() => vi.fn());
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/stores/auth", () => ({ useAuthStore: () => ({ isAuthenticated: false }) }));
vi.mock("@/utils/api", () => ({
  Hay: { invitations: { declineInvitation: { mutate: decline } } },
}));

describe("decline invitation", () => {
  beforeEach(() => {
    stubNuxtGlobals();
    vi.stubGlobal("ref", ref);
    vi.stubGlobal("onMounted", onMounted);
    decline.mockReset().mockResolvedValue({ success: true });
  });

  async function open(token: string) {
    vi.stubGlobal("useUrlToken", () => ref(token));
    const { default: Page } = await import("../pages/decline-invitation.vue");
    const wrapper = mount(Page, {
      global: {
        stubs: { ...uiStubs, NuxtLayout: { template: "<div><slot /></div>" } },
        mocks: { $t: (key: string) => key },
      },
    });
    await flushPromises();
    return wrapper;
  }

  it("does not decline when the link is only opened", async () => {
    const wrapper = await open("abc");
    expect(decline).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("declineInvitation.confirmTitle");
  });

  it("declines once confirmed", async () => {
    const wrapper = await open("abc");
    await wrapper.find("button").trigger("click");
    await flushPromises();
    expect(decline).toHaveBeenCalledExactlyOnceWith({ token: "abc" });
    expect(wrapper.text()).toContain("declineInvitation.title");
  });

  it("shows an error when the link has no token", async () => {
    const wrapper = await open("");
    expect(wrapper.text()).toContain("declineInvitation.noToken");
    expect(decline).not.toHaveBeenCalled();
  });
});
