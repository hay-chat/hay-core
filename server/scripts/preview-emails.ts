/**
 * Writes every email to disk so you can open it in a browser:
 *   npx tsx scripts/preview-emails.ts [output folder] [locale]
 * The examples are the ones the template tests render (tests/helpers/email-samples.ts).
 */
import * as fs from "fs";
import * as path from "path";
import { TemplateService } from "../services/template.service";
import { EMAIL_SAMPLES } from "../tests/helpers/email-samples";

async function main(): Promise<void> {
  const [outputDir = "/tmp/hay-emails", locale = "en"] = process.argv.slice(2);
  fs.mkdirSync(outputDir, { recursive: true });
  const service = new TemplateService();
  await service.initialize();
  for (const { name, template, variables } of EMAIL_SAMPLES) {
    const { html } = await service.render({
      template,
      locale,
      variables: {
        ...variables,
        assetsUrl: `file://${path.join(__dirname, "../assets/email")}`,
        fontUrl: process.env.EMAIL_HEADLINE_FONT_URL || "",
      },
      stripComments: true,
      minify: true,
    });
    fs.writeFileSync(path.join(outputDir, `${name.replace(/\W+/g, "-")}.html`), html);
  }
  console.log(`${EMAIL_SAMPLES.length} emails in ${outputDir} (${locale})`);
}

void main();
