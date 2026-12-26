// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, onMounted, ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { mountWithStubs, route, stubNuxtGlobals, translate } from "./component-harness";

const api = vi.hoisted(() => ({ consentRequest: vi.fn(), approve: vi.fn() }));
vi.mock("@/stores/auth", () => ({ useAuthStore: () => ({ isAuthenticated: true }) }));
vi.mock("@/stores/user", () => ({
  useUserStore: () => ({
    user: { email: "me@app.test" },
    currentOrganization: { name: "Acme" },
    organizations: [],
    activeOrganizationId: "org-1",
  }),
}));
vi.mock("@/utils/api", () => ({
  Hay: {
    mcpConnections: {
      consentRequest: { query: api.consentRequest },
      approve: { mutate: api.approve },
      deny: { mutate: vi.fn() },
    },
  },
}));

describe("MCP connection consent", () => {
  beforeEach(() => {
    stubNuxtGlobals();
    vi.stubGlobal("ref", ref);
    vi.stubGlobal("computed", computed);
    vi.stubGlobal("onMounted", onMounted);
    route.query = { request: "req" };
    api.consentRequest.mockResolvedValue({
      clientName: "Claude",
      redirectHost: "client.example",
      requestsWrite: true,
    });
    // Left pending so the page does not navigate away.
    api.approve.mockReset().mockReturnValue(new Promise(() => {}));
  });

  async function open() {
    const { default: Page } = await import("../pages/connect/mcp.vue");
    const wrapper = mountWithStubs(Page, {
      stubs: {
        "i18n-t": {
          props: ["keypath"],
          template: '<p>{{ keypath }} <slot name="host" /></p>',
        },
      },
    });
    await flushPromises();
    return wrapper;
  }

  it("flags the client name as unverified and shows where the person is sent back", async () => {
    const wrapper = await open();
    expect(wrapper.text()).toContain(translate("mcp.consent.unverified", { client: "Claude" }));
    expect(wrapper.text()).toContain("mcp.consent.redirectNotice client.example");
  });

  it("grants read-only access unless changes are switched on", async () => {
    const wrapper = await open();
    const allow = wrapper.findAll("button").find((b) => b.text() === "mcp.consent.allow");
    await allow?.trigger("click");
    expect(api.approve).toHaveBeenCalledExactlyOnceWith({ request: "req", allowWrite: false });
  });
});
