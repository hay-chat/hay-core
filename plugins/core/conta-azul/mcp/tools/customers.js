/**
 * Customer tool: "who is this customer in Conta Azul?".
 *
 *   conta_azul_find_customer   GET /v1/pessoas?documentos=|emails=|telefones= → GET /v1/pessoas/{id}
 *
 * Customer data: runs only for the verified customer (staff: anyone) and
 * returns only their record, with just the last 4 digits of the CPF/CNPJ.
 */

const { z } = require("zod");
const { callerIdentity } = require("@hay/plugin-sdk/identity");
const { handle } = require("../lib/format");
const { resolveOwnCustomer, shapePerson } = require("../lib/customers");

const CUSTOMER_LOOKUP = {
  document: z.string().optional().describe("Customer CPF or CNPJ, with or without punctuation, e.g. 123.456.789-09."),
  email: z.string().optional().describe("Customer email, e.g. ana@example.com."),
  phone: z.string().optional().describe("Customer phone with area code, e.g. (11) 98765-4321."),
  customer_id: z.string().optional().describe("Conta Azul customer id from an earlier answer, when known."),
};

function registerCustomerTools(server) {
  server.tool(
    "conta_azul_find_customer",
    "Find the customer's record in Conta Azul by CPF/CNPJ, email or phone (or customer_id): name, " +
      "emails, phones, city and the last 4 digits of the CPF/CNPJ. Works only for the verified " +
      "customer of the conversation. Other conta_azul_ tools accept the customer_id it returns.",
    CUSTOMER_LOOKUP,
    handle(async (args, extra) => {
      const person = await resolveOwnCustomer(callerIdentity(extra), args);
      const customer = shapePerson(person);
      return {
        customer,
        summary:
          `${customer.name || "Customer"}` +
          (customer.documentEnding ? ` (CPF/CNPJ ending ${customer.documentEnding})` : "") +
          (customer.active === false ? ", inactive in Conta Azul." : "."),
      };
    }),
  );
}

module.exports = { registerCustomerTools, CUSTOMER_LOOKUP };
