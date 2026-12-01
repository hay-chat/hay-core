// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";

const updateProfile = vi.fn();
vi.mock("@/utils/api", () => ({ Hay: { auth: { updateProfile: { mutate: updateProfile } } } }));
const toast = { success: vi.fn(), error: vi.fn() };
vi.mock("@/composables/useToast", () => ({ useToast: () => toast }));
const userStore = { user: { translationLanguage: null as string | null } };
vi.mock("@/stores/user", () => ({ useUserStore: () => userStore }));

vi.stubGlobal("useI18n", () => ({
  locale: ref("en"),
  t: (key: string, params?: Record<string, string>) =>
    params ? `${key} ${JSON.stringify(params)}` : key,
}));
const { default: TranslationOfferBanner } =
  await import("../components/conversations/TranslationOfferBanner.vue");

const ButtonStub = {
  props: ["loading", "disabled"],
  emits: ["click"],
  template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
};
const LanguageSelectStub = { props: ["modelValue", "label"], template: "<div />" };

const mountBanner = (step: "offer" | "automatic") =>
  mount(TranslationOfferBanner, {
    props: { step, conversationLanguage: "nl", readerLanguage: "en" },
    global: { stubs: { Button: ButtonStub, LanguageSelect: LanguageSelectStub } },
  });

describe("TranslationOfferBanner", () => {
  beforeEach(() => {
    updateProfile.mockReset();
    toast.success.mockReset();
    toast.error.mockReset();
    userStore.user.translationLanguage = null;
  });

  it("names both languages and offers to translate this conversation", async () => {
    const wrapper = mountBanner("offer");
    expect(wrapper.text()).toContain('offerTitle {"language":"Dutch"}');
    expect(wrapper.text()).toContain('offerAction {"language":"English"}');

    await wrapper.get('[data-testid="translation-offer-translate"]').trigger("click");
    expect(wrapper.emitted("translate")).toHaveLength(1);
    await wrapper.get('[data-testid="translation-offer-dismiss"]').trigger("click");
    expect(wrapper.emitted("dismiss")).toHaveLength(1);
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it("turns on automatic translation in the profile, in the reader's language by default", async () => {
    updateProfile.mockResolvedValue({});
    const wrapper = mountBanner("automatic");

    await wrapper.get('[data-testid="translation-offer-enable"]').trigger("click");
    await flushPromises();

    expect(updateProfile).toHaveBeenCalledWith({ translationLanguage: "en" });
    expect(userStore.user.translationLanguage).toBe("en");
    expect(wrapper.emitted("enabled")).toEqual([["en"]]);
    expect(toast.success).toHaveBeenCalled();
  });

  it("keeps translation off when saving fails", async () => {
    updateProfile.mockRejectedValue(new Error("offline"));
    const wrapper = mountBanner("automatic");

    await wrapper.get('[data-testid="translation-offer-enable"]').trigger("click");
    await flushPromises();

    expect(userStore.user.translationLanguage).toBeNull();
    expect(wrapper.emitted("enabled")).toBeUndefined();
    expect(toast.error).toHaveBeenCalled();
  });

  it("lets the reader decline automatic translation", async () => {
    const wrapper = mountBanner("automatic");
    await wrapper.get('[data-testid="translation-offer-not-now"]').trigger("click");
    expect(wrapper.emitted("dismiss")).toHaveLength(1);
    expect(updateProfile).not.toHaveBeenCalled();
  });
});
