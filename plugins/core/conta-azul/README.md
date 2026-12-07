# Conta Azul plugin

Connects a [Conta Azul](https://contaazul.com) account (Brazilian finance/ERP for small businesses:
customers, sales, receivables with boleto and Pix charges, products and services) to Hay, so the
agent can answer: what did I buy, what is the status of my sale, do I owe anything, send me the
boleto / Pix, and how much is this product or service.

Archetype A: a local MCP server (`mcp/`, CommonJS, native `fetch`) spawned over stdio by
`src/index.ts`. API: the current public API at `https://api-v2.contaazul.com` (the API migrated in
2025; the legacy `api.contaazul.com` v1 is not used). Every tool only reads.

## How it connects

OAuth 2.0 authorization code only. Hay.chat registers one **production** app in Conta Azul's
Developer Portal (one app serves many companies; each company authorizes it separately, per CNPJ).
The business clicks **Connect with Conta Azul**, signs in and authorizes. Core stores and refreshes
the tokens: access tokens last 1 hour, refresh tokens up to 2 years and **rotate on every refresh**
(core keeps the new one). The worker passes the current token to the MCP server before every call
(`startLocalStdio` with an `env` function), so a refreshed token is picked up without a restart.
The connection test reads the connected company (`GET /v1/pessoas/conta-conectada`).

| What           | Value                                                                       |
| -------------- | --------------------------------------------------------------------------- |
| Authorize      | `https://login.contaazul.com/#/oauth/authorize` (query after the `#`)       |
| Token, refresh | `POST https://api-v2.contaazul.com/oauth/token`                             |
| Scope          | fixed: `openid profile aws.cognito.signin.user.admin` (admin access in ERP) |
| `clientId`     | env `CONTA_AZUL_CLIENT_ID`, server only                                     |
| `clientSecret` | env `CONTA_AZUL_CLIENT_SECRET`, server only, encrypted                      |

### Server setup

1. Create a developer account at https://developers-portal.contaazul.com and **Criar uma aplicação →
   Produção** (a development app only redirects to `https://www.contaazul.com` and serves a test
   company; use it for testing with the test ERP login the portal gives).
2. Redirect URL of the production app: exactly `${API_URL}/oauth/callback`.
3. Set `CONTA_AZUL_CLIENT_ID` and `CONTA_AZUL_CLIENT_SECRET` on the Hay server. Treat them as high
   risk: Conta Azul deletes apps whose credentials leak.

### Not verified

- **Token endpoint authentication.** Conta Azul documents HTTP Basic client credentials on the
  code exchange and refresh, so the plugin sets `tokenEndpointAuth: "basic"`. Not yet tried
  against a live app.
- **PKCE.** Core always sends `code_challenge` (S256) and then `code_verifier`. Conta Azul's docs do
  not mention PKCE; whether the login accepts or ignores it is not verified.

## Tools

One tool per support step, not per endpoint. All are prefixed `conta_azul_` and all only read.

| Tool                               | Risk                | What it does                                                                                                                                                                 |
| ---------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conta_azul_find_customer`         | read, customer data | CPF/CNPJ, email or phone → the customer's record: name, emails, phones, city, last 4 digits of the CPF/CNPJ                                                                  |
| `conta_azul_list_customer_sales`   | read, customer data | The customer's sales (max 10, newest first): number, date, total, status (in progress, approved, invoiced, cancelled, quote…); filter open / invoiced / cancelled        |
| `conta_azul_get_sale`              | read                | Sale number or id → status, pending step, items with unit prices, totals, payment method, seller, installments with status and the payable boleto/Pix/link URL              |
| `conta_azul_list_customer_charges` | read, customer data | The customer's receivables in a due-date window (default 180 days back to 180 ahead, max 365): amount, paid, unpaid, status; for unpaid ones the boleto / Pix / link URL    |
| `conta_azul_search_catalog`        | read                | Name, SKU/code or EAN → active products (price, stock) and services (price). Never the cost                                                                                  |

Ownership: customer-data tools run only for the verified customer (core enforces it via
`customerData`) and return only a record carrying the verified email or phone; a verified customer
who types someone else's CPF/CNPJ, email or id gets nothing. A sale is shown only to staff, the
verified customer whose email/phone is on the customer record, or a shopper who typed the email or
phone on it. A CPF/CNPJ never opens a sale on its own (it is printed on invoices and boletos): when
given, it is checked in addition to the email/phone. When several sales share a number, a
non-staff caller only sees the ones that are theirs; otherwise only the count. Lists are also filtered by customer id after the API's own filter. Only the
last 4 digits of a CPF/CNPJ are ever returned.

Payment links: an installment's `solicitacoes_cobrancas` lists its charges; the tool offers the
latest one whose status still allows paying (`REGISTRADO`, `AGUARDANDO_CONFIRMACAO`,
`REMESSA_GERADO`, `REMESSA_PENDENTE`) and that has a `url`. Charges are read for at most 5 unpaid
installments per call.

Deliberately absent: creating or changing sales, issuing, cancelling or settling charges (baixas),
creating or editing customers, issuing invoices. They move money or change the books, so they stay
with the business.

## Limits and errors

600 requests per minute and 10 per second per connected company
(https://developers.contaazul.com/commonmistakes). Requests from this server run one at a time at
least 110 ms apart; a 429 is retried when `Retry-After` is at most 5 s, otherwise reported as
`RATE_LIMITED`; 5xx and network failures are retried twice with backoff (all calls are GETs).

Errors are `{ code, retryable, message }` from `@hay/plugin-sdk/tool-errors`: `NOT_FOUND` with the
next step, `BAD_INPUT` (Conta Azul's validation message is relayed), `PRECONDITION` (identity,
ambiguous match), `AUTH_FAILED`, `SCOPE_MISSING`, `RATE_LIMITED`, `PROVIDER_DOWN`.

## Unverified assumptions

Marked `TODO(verify)` in the code or listed here; check against a live account:

- The format `GET /v1/pessoas?documentos=` expects (digits are sent; `busca` is tried next), and the
  phone format `telefones=` matches (national digits are sent).
- The `situacao.nome` values in `GET /v1/venda/busca` results are the same enum as in
  `GET /v1/venda/{id}` (`APROVADO`, `FATURADO`, `CANCELADO`…); unknown values fall back to the
  `descricao` text, and the `status` filter then does not match them.
- `GET /v1/servicos` is documented as returning an array of pages; a single page object is accepted
  too.
- Array query filters are sent by repeating the parameter (documented for the finance API, assumed
  for sales).

## Alternative: Conta Azul's hosted MCP

Conta Azul also runs its own MCP server (`https://api-v2.contaazul.com/mcp`,
https://developers.contaazul.com/guide_what_is_mcp) with read and write tools. A partner app must be
released for it by Conta Azul (chat in the portal or api@contaazul.com). It was not used: its tools
mirror the API (including writes such as creating sales and charges), and per-customer ownership
checks could not be enforced in the tools.

## Development

```bash
# from the repo root
npm run build --workspace=plugins/core/conta-azul
npm run test --workspace=plugins/core/conta-azul
# mcp/ dependencies (not installed by the build; see the build-plugin skill, "mcp/ dependency gap")
cd plugins/core/conta-azul/mcp && npm install --ignore-scripts
```

Docs: https://developers.contaazul.com/auth (OAuth flow), /requestingcode, /changecode,
/renewingaccesstoken, /makingcalls, /commonmistakes; OpenAPI: /open-api-docs/open-api-person,
/docs/sales-apis-openapi, /open-api-docs/open-api-finance, /open-api-docs/open-api-inventory,
/open-api-docs/open-api-service (all under https://developers.contaazul.com).
