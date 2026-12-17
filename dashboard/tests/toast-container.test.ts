// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import ToastContainer from "../components/ui/ToastContainer.vue";
import { useToast } from "../composables/useToast";

describe("ToastContainer", () => {
  it("shows the detail line as well as the title", async () => {
    const wrapper = mount(ToastContainer, { global: { mocks: { $t: (key: string) => key } } });
    const { error, remove } = useToast();
    const id = error("Could not save", "The name is already taken");
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("Could not save");
    expect(wrapper.text()).toContain("The name is already taken");
    remove(id);
  });
});
