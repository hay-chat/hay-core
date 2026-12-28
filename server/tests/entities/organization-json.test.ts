import { describe, it, expect } from "@jest/globals";
import { Organization } from "@server/entities/organization.entity";

const withSettings = (settings: Record<string, unknown>) =>
  Object.assign(new Organization(), {
    id: "org-1",
    settings,
    userOrganizations: [{ id: "membership-1" }],
  });

describe("Organization JSON", () => {
  it("leaves out the stored LLM key and says that one is set", () => {
    const organization = withSettings({
      defaultLanguage: "en",
      llm: { chat: { vendor: "openai", apiKeyEncrypted: "x" } },
    });

    const json = JSON.stringify(organization);
    const parsed = JSON.parse(json);

    expect(json).not.toContain("apiKeyEncrypted");
    expect(parsed.settings.llm.chat).toEqual({ vendor: "openai", hasApiKey: true });
    expect(parsed.settings.defaultLanguage).toBe("en");
    expect(parsed.userOrganizations).toBeUndefined();
    // The live entity still has the key for the LLM provider
    expect(organization.settings?.llm?.chat?.apiKeyEncrypted).toBe("x");
  });

  it("leaves settings without a key unchanged", () => {
    const settings = { testModeDefault: true };
    expect(JSON.parse(JSON.stringify(withSettings(settings))).settings).toEqual(settings);
  });
});
