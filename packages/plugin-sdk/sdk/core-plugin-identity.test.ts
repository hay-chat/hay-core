/**
 * Hard check for core plugins: a plugin that declares `customerData` tools on a
 * local MCP server must import the identity helper, which is how those tools
 * return only the verified customer's records. Static: it catches a forgotten
 * helper, not a wrongly used one.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const CORE = resolve(__dirname, "../../../plugins/core");

/** Plugins exempt from the helper, and why. */
const EXEMPT: Record<string, string> = {
  hubspot: "hosted server only: core runs its customer-data tools for staff alone",
};

const SKIPPED_DIRS = new Set(["node_modules", "dist", "test", "tests", "__tests__"]);

/** A customerData declaration other than a literal empty list. */
const DECLARES_CUSTOMER_DATA = /\bcustomerData\s*:(?!\s*\[\s*\])/;
const IMPORTS_IDENTITY = /(\brequire\(|\bfrom\s+|\bimport\()\s*["']@hay\/plugin-sdk\/identity["']/;

function sources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : sources(path);
    const isSource = /\.[cm]?[jt]s$/.test(entry.name) && !/\.test\./.test(entry.name);
    return isSource ? [readFileSync(path, "utf8")] : [];
  });
}

const customerDataPlugins = readdirSync(CORE)
  .map((name) => ({
    name,
    files: [...sources(join(CORE, name, "mcp")), ...sources(join(CORE, name, "src"))],
  }))
  .filter(({ files }) => files.some((file) => DECLARES_CUSTOMER_DATA.test(file)));

describe("core plugins with customer data", () => {
  it.each(customerDataPlugins.filter(({ name }) => !(name in EXEMPT)))(
    "$name imports the identity helper",
    ({ files }) => {
      expect(files.some((file) => IMPORTS_IDENTITY.test(file))).toBe(true);
    },
  );

  it("exempts only plugins that declare customer data", () => {
    const names = customerDataPlugins.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(Object.keys(EXEMPT)));
  });
});
