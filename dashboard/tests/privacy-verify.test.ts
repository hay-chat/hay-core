// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, onMounted, ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { route, stubNuxtGlobals, uiStubs } from "./component-harness";

const api = vi.hoisted(() => ({ confirmExport: vi.fn(), confirmDeletion: vi.fn() }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/utils/api", () => ({
  Hay: {
    privacy: {
      confirmExport: { mutate: api.confirmExport },
      confirmDeletion: { mutate: api.confirmDeletion },
    },
  },
}));

describe("privacy request verification", () => {
  beforeEach(() => {
    stubNuxtGlobals();
    vi.stubGlobal("ref", ref);
    vi.stubGlobal("computed", computed);
    vi.stubGlobal("onMounted", onMounted);
    api.confirmExport.mockReset().mockResolvedValue({ message: "ok" });
    api.confirmDeletion.mockReset().mockResolvedValue({ message: "ok" });
  });

  async function open(token: string, type: string) {
    route.query = { type };
    vi.stubGlobal("useUrlToken", () => ref(token));
    const { default: Page } = await import("../pages/privacy/verify.vue");
    const wrapper = mount(Page, {
      global: {
        stubs: {
          ...uiStubs,
          Alert: { template: "<div><slot /></div>" },
          AlertTitle: { template: "<div><slot /></div>" },
          AlertDescription: { template: "<div><slot /></div>" },
        },
        mocks: { $t: (key: string) => key },
      },
    });
    await flushPromises();
    return wrapper;
  }

  it.each([
    ["export", "privacyVerify.confirmExportAction", api.confirmExport, api.confirmDeletion],
    ["deletion", "privacyVerify.confirmDeletionAction", api.confirmDeletion, api.confirmExport],
  ])("confirms a %s request only after a click", async (type, action, called, other) => {
    const wrapper = await open("abc", type);
    expect(api.confirmExport).not.toHaveBeenCalled();
    expect(api.confirmDeletion).not.toHaveBeenCalled();

    const button = wrapper.findAll("button").find((b) => b.text() === action);
    await button?.trigger("click");
    await flushPromises();

    expect(called).toHaveBeenCalledExactlyOnceWith({ token: "abc" });
    expect(other).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("privacyVerify.requestConfirmed");
  });

  it.each([
    ["", "deletion"],
    ["abc", "something-else"],
  ])("shows an error for an incomplete link (token %j, type %s)", async (token, type) => {
    const wrapper = await open(token, type);
    expect(wrapper.text()).toContain("privacyVerify.verificationFailed");
    expect(wrapper.text()).not.toContain("privacyVerify.confirmDeletionAction");
    expect(api.confirmExport).not.toHaveBeenCalled();
    expect(api.confirmDeletion).not.toHaveBeenCalled();
  });
});
