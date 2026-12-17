// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import Button from "../components/ui/Button.vue";
import { tooltipStubs } from "./component-harness";

const mountButton = (props: Record<string, unknown>) =>
  mount(Button, { props, global: { stubs: tooltipStubs } });

describe("Button tooltip", () => {
  it("names an icon-only button for screen readers and in the tooltip", async () => {
    const onClick = vi.fn();
    const wrapper = mountButton({
      tooltip: "Create Playbook",
      size: "icon",
      "data-testid": "create",
      onClick,
    });
    const buttons = wrapper.findAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].attributes("aria-label")).toBe("Create Playbook");
    expect(buttons[0].attributes("data-testid")).toBe("create");
    expect(buttons[0].classes()).toContain("btn-size-icon");
    await buttons[0].trigger("click");
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("renders a plain button without one", () => {
    const wrapper = mountButton({ size: "icon" });
    expect(wrapper.element.tagName).toBe("BUTTON");
    expect(wrapper.attributes("aria-label")).toBeUndefined();
  });
});
