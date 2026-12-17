import { describe, it, expect } from "@jest/globals";
import { listPlaybookTemplates, TEMPLATE_LOCALES } from "@server/services/playbook-templates";

describe("playbook templates", () => {
  it("offers the same templates in every language", () => {
    const ids = listPlaybookTemplates("en").map((template) => template.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const locale of TEMPLATE_LOCALES) {
      expect(listPlaybookTemplates(locale).map((template) => template.id)).toEqual(ids);
    }
  });

  const all = TEMPLATE_LOCALES.flatMap((locale) =>
    listPlaybookTemplates(locale).map((template) => ({ locale, ...template })),
  );

  it.each(all)("$locale $id fits the editor's limits", ({ title, trigger }) => {
    expect(title.length).toBeLessThanOrEqual(255);
    expect(trigger.length).toBeLessThanOrEqual(250);
  });

  it.each(all)("$locale $id says which action to add", ({ setup }) => {
    expect(setup).toContain("@");
  });

  it.each(all)("$locale $id never claims approvals hold an action", ({ instructions }) => {
    expect(instructions).not.toMatch(/require approval|requires approval|on hold|held for/i);
  });

  // No plugin action is enabled until the merchant adds one, so each must have a way out.
  it.each(all.filter(({ id }) => id !== "product-problem"))(
    "$locale $id hands over to the team when it has no action to use",
    ({ instructions }) => {
      expect(instructions).toMatch(
        /hand the conversation to the team|draag het gesprek .*over aan het team|passe a conversa para a equipe/i,
      );
    },
  );

  it.each([
    ["en", /Never give medical/, /lot or batch number/],
    ["nl", /Geef nooit medisch/, /lot- of batchnummer/],
    ["pt-BR", /Nunca dê orientação médica/, /número do lote/],
  ] as const)("%s product-problem keeps its health guardrail and checklist", (locale, ...texts) => {
    const template = listPlaybookTemplates(locale).find(({ id }) => id === "product-problem")!;
    expect(template.instructions).toContain("complete_product_case");
    expect(template.instructions).toContain("inspect_attachment");
    for (const text of texts) expect(template.instructions).toMatch(text);
  });
});
