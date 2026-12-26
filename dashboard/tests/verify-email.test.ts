// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, onMounted, ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { route, stubNuxtGlobals, uiStubs } from "./component-harness";

const api = vi.hoisted(() => ({ verifyEmail: vi.fn(), verifyEmailChange: vi.fn(), me: vi.fn() }));
vi.mock("@/utils/api", () => ({
  Hay: {
    auth: {
      verifyEmail: { mutate: api.verifyEmail },
      verifyEmailChange: { mutate: api.verifyEmailChange },
      me: { query: api.me },
    },
  },
}));
vi.mock("@/composables/useToast", () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ setUser: vi.fn() }) }));

describe("verify email", () => {
  beforeEach(() => {
    stubNuxtGlobals();
    vi.stubGlobal("ref", ref);
    vi.stubGlobal("computed", computed);
    vi.stubGlobal("onMounted", onMounted);
    vi.stubGlobal("useUrlToken", () => ref("abc"));
    api.verifyEmail.mockReset().mockResolvedValue({ success: true });
    api.verifyEmailChange.mockReset().mockResolvedValue({ success: true });
    api.me.mockReset().mockResolvedValue({ organizations: [] });
  });

  async function open(query: Record<string, string>) {
    route.query = query;
    const { default: Page } = await import("../pages/verify-email.vue");
    const box = { template: "<div><slot /></div>" };
    const wrapper = mount(Page, {
      global: {
        stubs: { ...uiStubs, CardFooter: box, Alert: box, AlertDescription: box },
        components: uiStubs,
      },
    });
    await flushPromises();
    return wrapper;
  }

  async function submit(wrapper: Awaited<ReturnType<typeof open>>) {
    await wrapper.find("form").trigger("submit");
    await flushPromises();
  }

  it.each([{ type: "signup" }, {}])("verifies nothing when the link is only opened", async (q) => {
    await open(q as Record<string, string>);
    expect(api.verifyEmail).not.toHaveBeenCalled();
    expect(api.verifyEmailChange).not.toHaveBeenCalled();
  });

  it("confirms a signup with the password once submitted", async () => {
    const wrapper = await open({ type: "signup" });
    await wrapper.find('input[aria-label="Password"]').setValue("CorrectHorse9!");
    await submit(wrapper);
    expect(api.verifyEmail).toHaveBeenCalledExactlyOnceWith({
      token: "abc",
      password: "CorrectHorse9!",
    });
    expect(api.verifyEmailChange).not.toHaveBeenCalled();
  });

  it("lets the password be typed again after a failed attempt", async () => {
    api.verifyEmail.mockRejectedValueOnce(new Error("Incorrect password"));
    const wrapper = await open({ type: "signup" });
    await wrapper.find('input[aria-label="Password"]').setValue("wrong-password");
    await submit(wrapper);
    expect(wrapper.text()).toContain("Incorrect password");

    const retry = wrapper.findAll("button").find((b) => b.text() === "Try Again")!;
    await retry.trigger("click");
    await flushPromises();
    expect(api.verifyEmail).toHaveBeenCalledTimes(1);
    expect(wrapper.find('input[aria-label="Password"]').exists()).toBe(true);
  });

  it("confirms an email change once submitted, without asking for a password", async () => {
    const wrapper = await open({});
    expect(wrapper.find('input[aria-label="Password"]').exists()).toBe(false);
    await submit(wrapper);
    expect(api.verifyEmailChange).toHaveBeenCalledExactlyOnceWith({ token: "abc" });
  });
});
