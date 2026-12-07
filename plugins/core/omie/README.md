# Omie plugin

Connects an Omie ERP company so the agent can find a customer by CPF/CNPJ or email, list their
sales orders with status, share an NF-e with its DANFE and XML links, list their open receivables
with the boleto link, and look up products with stock. Every tool only reads. The bundled MCP
server in `mcp/` calls Omie's JSON API (`https://app.omie.com.br/api/v1/<service>/`).

Docs used:

- Service list and per-method docs: <https://developer.omie.com.br/service-list/> (each service URL,
  e.g. <https://app.omie.com.br/api/v1/geral/clientes/>, documents its methods and fields).
- Request format: <https://ajuda.omie.com.br/pt-BR/articles/5412721-caracteristicas-e-recomendacoes>
- Limits and the redundant-request rule:
  <https://ajuda.omie.com.br/pt-BR/articles/8112984-limites-de-consumo-da-api-do-omie>
- Errors: <https://ajuda.omie.com.br/pt-BR/articles/8001888-tratando-os-erros-de-api>
- Keys: <https://ajuda.omie.com.br/pt-BR/articles/499061-obtendo-a-chave-de-acesso-para-integracoes-de-api>

## How it connects

Omie has no OAuth for integrations. Every call is a POST with
`{ "call": "<Method>", "app_key": "…", "app_secret": "…", "param": [ { … } ] }`. Each Omie
company is an "app" with its own key pair; an administrator finds it under **Meus Aplicativos →
gear → Resumo do App → Chave de Integração (API)**. The keys give full API access to that company
(Omie has no read-only scope), so the plugin only ever calls read methods.

`onValidateAuth` calls `geral/empresas` → `ListarEmpresas` (one record). `onStart` passes the keys
to the MCP server as `OMIE_APP_KEY` / `OMIE_APP_SECRET`.

### Settings

| Field       | Meaning                                  |
| ----------- | ---------------------------------------- |
| `appKey`    | The company's App Key                    |
| `appSecret` | The company's App Secret (encrypted)     |

No host env vars are needed.

## Tools

| Tool                        | Risk            | Omie methods                                                                                         |
| --------------------------- | --------------- | ---------------------------------------------------------------------------------------------------- |
| `omie_find_customer`        | read (customer) | `ListarClientes` by `clientesFiltro.cnpj_cpf`, or a scan of the 300 newest customers for email/phone |
| `omie_list_customer_orders` | read (customer) | customer lookup → `ListarPedidos` (`filtrar_por_cliente`, last page first) + `ListarEtapasFaturamento` |
| `omie_get_order`            | read            | `ListarPedidos` (`numero_pedido_de/ate`) or `ConsultarPedido` → `ConsultarCliente` (ownership)        |
| `omie_get_invoice`          | read            | `ConsultarNF` (`nNF`/`serie` or `nIdPedido`) → `ConsultarCliente` → `ObterNfe` (`cPdf`, `cLinkPortal`) |
| `omie_list_receivables`     | read (customer) | customer lookup → `ListarContasReceber` (`filtrar_cliente`) → `ObterBoleto` for up to 3 open titles   |
| `omie_search_products`      | read            | `ListarProdutosResumido` (EAN, code, then description) → one `ListarPosEstoque` for all matches       |

"read (customer)" tools are marked `customerData`: core runs them only for a verified customer and
they return only records whose email or phone matches that customer. Order and invoice reads need
the verified customer or the email/phone the shopper gave matching the Omie customer
(`@hay/plugin-sdk/identity`). The NF-e XML is not returned (large, full tax record); the portal
link offers it. Boleto links from `ObterBoleto` last 24 hours.

Out of scope on purpose: creating, changing, cancelling or invoicing orders; issuing, extending
or cancelling boletos; Pix charges; stock changes.

## Omie's consumption rules, and how the client follows them

`mcp/lib/client.js`, per process (one per org):

- **Redundant requests**: Omie answers the same record only once per 60 s. Every answer, including
  "no records", is cached for 90 s, and kept 10 minutes as a fallback when Omie refuses a repeat.
  Customer records seen in lists are reused instead of calling `ConsultarCliente` again.
- **Error blocking**: the 10th failing request per IP + app key + method blocks the method for
  30 minutes (HTTP 425). The client pauses a method for 60 s after 5 failures in a minute, and for
  30 minutes after a 425, answering `RATE_LIMITED` with a hand-off hint.
- **Concurrency**: at most 2 requests at once per method (Omie allows 4).
- **Retries**: one retry on 429 (honouring `Retry-After`, max 5 s), network errors and 5xx without
  an Omie fault. Only read methods are called, so a retry cannot duplicate anything.
- 406 (API add-on not contracted) and 204 (add-on inactive) map to `SCOPE_MISSING`.
- Omie HTML-escapes `& < > ' " |` in returned strings; the client decodes them.

## Build & test

```bash
npm run build --workspace=plugins/core/omie   # tsc for src/
npm test      --workspace=plugins/core/omie   # vitest: mocked-fetch tool + client tests, stdio list-tools
```

`mcp/` is plain CommonJS (`@modelcontextprotocol/sdk` + `zod`, native `fetch`); run
`npm install` inside `mcp/` (as `scripts/build-plugins.sh` does) before starting it.

## Assumptions to verify against a live account

Checked against the docs; no Omie account was available for a real call.

- The exact text of the redundant-request, "no records" and invalid-key faults. The client matches
  them by pattern (`redundante` / `já foi realizada`, `Não existem registros` / `não cadastrad`,
  `chave de acesso` / `app_key`).
- `clientesFiltro.cnpj_cpf` matches the masked document (`123.456.789-09`); the tool sends it
  masked and then compares digits.
- The customer list cannot filter by email or phone (the docs say only code, CPF/CNPJ, names,
  `inativo` and tags filter), so email/phone lookups only scan the 300 most recent customers.
- `status_titulo` values ("A VENCER", "ATRASADO", "RECEBIDO", …) are matched by pattern; the docs do
  not list them.
- `ListarPosEstoque` with `lista_produtos` returns one row per product (rows are summed if not).
- Billing step names come from `ListarEtapasFaturamento`, operation `11` (Venda de Produto).
