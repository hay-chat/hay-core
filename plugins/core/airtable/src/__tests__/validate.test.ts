/**
 * Saving the settings: the customer email field has to exist in an enabled
 * table, or the assistant would treat no row as belonging to anyone.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import plugin from "../index.js";

const silent = { info() {}, warn() {}, error() {}, debug() {} };

const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

async function validate(ownerEmailField: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/whoami")) return reply({ id: "usr1" });
      if (url.endsWith("/tables")) {
        return reply({
          tables: [
            { id: "tbl1", name: "Orders", fields: [{ name: "Email" }] },
            { id: "tbl2", name: "Stores", fields: [{ name: "City" }] },
          ],
        });
      }
      return reply({ bases: [{ id: "app1", name: "Shop" }] });
    }),
  );
  const config: Record<string, string> = {
    apiToken: "pat",
    tables: "Shop / Orders\nShop / Stores",
    ownerEmailField,
  };
  const definition = plugin({ logger: silent } as never);
  return definition.onValidateAuth!({
    config: { getOptional: (key: string) => config[key] },
    logger: silent,
  } as never);
}

afterEach(() => vi.unstubAllGlobals());

describe("airtable settings validation", () => {
  it("rejects a customer email field that no enabled table has", async () => {
    await expect(validate("Emial")).rejects.toThrow('No enabled table has a field called "Emial"');
  });

  it("accepts a field that one enabled table has, ignoring case", async () => {
    await expect(validate(" email ")).resolves.toBe(true);
  });

  it("accepts an empty setting", async () => {
    await expect(validate("")).resolves.toBe(true);
  });
});
