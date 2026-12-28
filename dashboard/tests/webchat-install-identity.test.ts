// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { mountWithStubs, stubNuxtGlobals } from "./component-harness";

/**
 * "Require expiring signatures" sits with the identity secret: it acts
 * straight away, and turning it on (which can sign customers out of a website
 * that still sends the old signatures) asks first.
 */

const state = {
  form: ref({ allowedDomains: "", pageToolsEnabled: false, pageToolsOrigins: "" }),
  saved: ref({ isEnabled: true }),
  lastSeenAt: ref(null),
  lastSeenOrigin: ref(null),
  requireExpiringIdentity: ref(false),
  settingRequireExpiringIdentity: ref(false),
  setRequireExpiringIdentity: vi.fn(async (required: boolean) => {
    state.requireExpiringIdentity.value = required;
  }),
};
vi.mock("@/composables/useWebchatSettings", () => ({ useWebchatSettings: () => state }));
vi.mock("@/utils/api", () => ({ Hay: {}, HayApi: {} }));
vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/composables/useDomain", () => ({
  useDomain: () => ({ getApiUrl: () => "https://api.hay.test" }),
}));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ activeOrganizationId: "org-1" }) }));

import WebchatInstallTab from "../components/webchat/WebchatInstallTab.vue";

/** Shows its title while open, with one button that confirms. */
const ConfirmDialog = defineComponent({
  name: "ConfirmDialog",
  props: { open: Boolean, title: { type: String, default: "" } },
  emits: ["confirm", "update:open"],
  setup(props, { emit }) {
    return () =>
      props.open
        ? h("div", { "data-dialog": props.title }, [
            h("button", { "data-confirm": props.title, onClick: () => emit("confirm") }),
          ])
        : null;
  },
});

const mountTab = () => mountWithStubs(WebchatInstallTab, { stubs: { ConfirmDialog } });
const toggle = (wrapper: ReturnType<typeof mountTab>) =>
  wrapper
    .findAllComponents({ name: "Input" })
    .find((input) => input.props("label") === "webchat.install.requireExpiring")!;
const TITLE = "webchat.install.requireExpiringTitle";

describe("Webchat install: require expiring signatures", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubNuxtGlobals();
    state.requireExpiringIdentity.value = false;
  });

  it("shows the saved value", () => {
    state.requireExpiringIdentity.value = true;
    expect(toggle(mountTab()).props("modelValue")).toBe(true);
  });

  it("asks before turning it on, and only then changes it", async () => {
    const wrapper = mountTab();

    toggle(wrapper).vm.$emit("update:modelValue", true);
    await flushPromises();

    expect(state.setRequireExpiringIdentity).not.toHaveBeenCalled();
    expect(wrapper.find(`[data-dialog="${TITLE}"]`).exists()).toBe(true);

    await wrapper.find(`[data-confirm="${TITLE}"]`).trigger("click");
    await flushPromises();

    expect(state.setRequireExpiringIdentity).toHaveBeenCalledWith(true);
    expect(wrapper.find(`[data-dialog="${TITLE}"]`).exists()).toBe(false);
    expect(toggle(wrapper).props("modelValue")).toBe(true);
  });

  it("turns it off straight away", async () => {
    state.requireExpiringIdentity.value = true;
    const wrapper = mountTab();

    toggle(wrapper).vm.$emit("update:modelValue", false);
    await flushPromises();

    expect(state.setRequireExpiringIdentity).toHaveBeenCalledWith(false);
    expect(wrapper.find(`[data-dialog="${TITLE}"]`).exists()).toBe(false);
  });
});
