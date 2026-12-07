/**
 * Company tool: "make sure their company is in the CRM".
 *
 *   attio_find_or_create_company  companies query by domain → reuse, or assert
 *                                 a new company on `domains`
 *
 * Anyone may use it: finding a company changes nothing, and creating one only
 * adds a record for the team. The details, and whether the company was new, are
 * shown only to staff or to the verified customer whose email is on that domain:
 * anyone else gets the same answer either way, so the tool cannot be used to
 * learn which companies are in the CRM.
 */

const { z } = require("zod");
const { toolError } = require("@hay/plugin-sdk/tool-errors");
const { handle, clean, cleanDomain } = require("../lib/format");
const { identityOf } = require("../lib/access");
const { findOrCreateCompany, shapeCompany, isFreeMailDomain } = require("../lib/attio");

const emailDomain = (email) =>
  String(email || "")
    .trim()
    .toLowerCase()
    .split("@")[1] || "";

function registerCompanyTools(server) {
  server.tool(
    "attio_find_or_create_company",
    "Find the customer's company in Attio by its website domain, or create it: pass the " +
      "website (acme.com, https://www.acme.com) or a work email (ana@acme.com), and the name " +
      "for a new company. Free email providers (gmail.com…) are refused. Works for any " +
      "visitor; the company's details are shown only to staff or to a verified customer with " +
      "an email on that domain.",
    {
      domain: z
        .string()
        .describe("Company website, domain or a work email, e.g. acme.com or ana@acme.com"),
      name: z.string().optional().describe("Company name, used when it is created, e.g. Acme Ltd"),
    },
    handle(async (args, extra) => {
      const identity = identityOf(extra);
      const domain = cleanDomain(args.domain);
      if (!domain) {
        throw toolError("BAD_INPUT", "Ask for the company's website.", {
          details: { field: "domain" },
        });
      }
      if (isFreeMailDomain(domain)) {
        throw toolError(
          "BAD_INPUT",
          `${domain} is an email provider, not a company. Ask for the company's website.`,
          { details: { field: "domain" } },
        );
      }

      const { company, created } = await findOrCreateCompany(domain, clean(args.name));
      const visible =
        identity.trust === "staff" ||
        (identity.trust === "verified" && emailDomain(identity.email) === domain);
      if (!visible) {
        return {
          company: { domain },
          summary: `The company with the domain ${domain} is on record in Attio.`,
        };
      }
      const shaped = shapeCompany(company);
      return {
        created,
        company: shaped,
        summary: created
          ? `Added the company ${shaped.name} (${domain}) to Attio.`
          : `${shaped.name} (${domain}) is already in Attio.`,
      };
    }),
  );
}

module.exports = { registerCompanyTools };
