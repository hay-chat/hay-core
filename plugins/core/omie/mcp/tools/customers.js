/**
 * Customer tool — "which details do you have for me?", and the first step of
 * every customer-data playbook.
 *
 *   omie_find_customer  ListarClientes (clientesFiltro.cnpj_cpf), or a scan of the
 *                       newest customers for an email / phone
 *
 * Only the verified customer's own records are returned (staff: any).
 */

const { z } = require("zod");
const { handle } = require("../lib/format");
const { resolveCustomers, shapeClient } = require("../lib/omie");

const CUSTOMER_SHAPE = {
  document: z
    .string()
    .optional()
    .describe("Customer's CPF or CNPJ, with or without punctuation (e.g. 123.456.789-09)."),
  email: z.string().optional().describe("Customer's email, when there is no CPF/CNPJ."),
  phone: z.string().optional().describe("Customer's phone with area code, when there is no email."),
};

function registerCustomerTools(server) {
  server.tool(
    "omie_find_customer",
    "Find the customer's own registration in Omie by CPF/CNPJ (most reliable) or by email or " +
      "phone: name, emails, phones and address on file, CPF/CNPJ masked, and the customer_id " +
      "other Omie tools accept. Works only for the verified customer of the conversation. A " +
      "search by email or phone only covers the most recent customers; if it finds nothing, " +
      "ask for the CPF/CNPJ.",
    CUSTOMER_SHAPE,
    handle(async (args, extra) => {
      const { clients } = await resolveCustomers(args, extra);
      const shaped = clients.map(shapeClient);
      const one = shaped[0];
      return {
        customers: shaped,
        summary:
          shaped.length === 1
            ? `Found the customer's registration: ${one.name}` +
              (one.emails?.[0] ? `, ${one.emails[0]}` : "") +
              (one.address?.city ? `, ${one.address.city}` : "") +
              "."
            : `Found ${shaped.length} registrations for this customer; ask which one is theirs ` +
              "and pass its customer_id to the next tool.",
      };
    }),
  );
}

module.exports = { registerCustomerTools, CUSTOMER_SHAPE };
