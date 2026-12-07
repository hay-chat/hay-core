# Mercado Livre (Hay.chat plugin)

Tools for a support agent working for a Mercado Livre seller. Archetype A: a
local stdio MCP server in `mcp/` wraps the Mercado Livre REST API
(`api.mercadolibre.com`). Not a channel: questions and post-sale messages do
not arrive in Hay.chat as conversations (see "Channel follow-up" below).

Customer docs: `docs/user-guide/integrations/mercado-livre.md` (hay-docs).

## Connect

OAuth only, with Hay.chat's own Mercado Livre application. Its credentials come
from the server env: `MERCADOLIVRE_CLIENT_ID` (App ID) and
`MERCADOLIVRE_CLIENT_SECRET` (Secret Key). When they are unset the plugin page
says connecting is unavailable.

Application setup (developers.mercadolivre.com.br > Minhas aplicações):

- Redirect URI: `${API_URL}/oauth/callback` (must match exactly, no variable parts)
- PKCE enabled (core always sends `code_challenge`)
- Scopes: read, write, offline_access
- Functional permissions: orders/sales, questions and answers, post-sale
  messages, claims/post-purchase, items, shipments

The authorization page is `auth.mercadolivre.com.br` (Brazil). Sellers must
authorize with their main account: operator/collaborator logins get
`invalid_operator_user_id`. Core stores and refreshes the tokens: access tokens
last 6 hours, refresh tokens are single-use (each refresh returns a new one)
and expire after 6 months or 4 months without API use.

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `mercadolivre_find_orders` | read, customerData | Search the seller's sales (number, item, buyer nickname, status, dates). Seller's team only. |
| `mercadolivre_get_order` | read | A sale (order or pack) with items, payments, shipment status, claims, supportSummary. |
| `mercadolivre_track_shipment` | read | Mercado Envios status, tracking number, carrier link, delivery dates, delays, history. No address. |
| `mercadolivre_list_questions` | read | Pre-sale questions on the seller's listings (default unanswered), with listing titles. |
| `mercadolivre_get_question` | read | One question with full listing context and earlier answers on the listing. |
| `mercadolivre_answer_question` | other_write | Answer an UNANSWERED question. Max 2,000 chars, no contact data or links. Never retried. |
| `mercadolivre_get_item` | read | A listing by id/link, SKU or title words: price, real stock per variation, status, details. |
| `mercadolivre_get_claims` | read | Claims/mediations/returns of a sale, one claim, or (team) all open claims. |
| `mercadolivre_get_messages` | read | A sale's post-sale conversation (not marked read), block reason, can-reply; (team) unread list. |
| `mercadolivre_send_message` | other_write | Reply in a buyer-started conversation, within Mercado Livre's rules. Seller's team only. Never retried. |

### Who may open a sale

Mercado Livre does not give sellers the buyer's email or phone, so
`@hay/plugin-sdk/identity` matching cannot be used. A sale opens for core's
`staff` identity (playground, simulations), or when the caller gives the sale
number and the buyer's Mercado Livre nickname, matched against the buyer on
the sale. Nicknames are public, so there is no customer-facing search by
nickname. Errors never echo sale data.

Sending a post-sale message (`mercadolivre_send_message`) is staff-only: the
sale number and nickname are typed claims, and core has no verified Mercado
Livre buyer identity to match, so a chat visitor can never post in the
buyer-seller thread. It is refused before Mercado Livre is called.

### Post-sale messaging rules (`mcp/lib/messaging.js`)

- The seller cannot start a conversation. Seller-initiated contact through
  "motivos para se comunicar" (action guide, capped templates) is not used.
- Blocked conversations (`blocked_by_*` substatus) are explained and nothing is sent.
- One reply per buyer message: the latest message must be the buyer's.
- MLB/MLC replies go to the country's messaging agent user id; a
  `/conversations/{type}` path from the GET is used as the POST route.
- At most 350 characters, Latin-1 only (no emoji), no CRLF/control chars/`<>`,
  no emails, URL shorteners, payment or social links (`mcp/lib/text-policy.js`).
- No attachments. Conversations are read with `mark_as_read=false`.

## Known limits

- The stdio MCP server gets the access token at start. Tokens last 6 hours; a
  worker that stays busy longer keeps the old token until it restarts (idle
  workers stop after ~5 minutes). A 401 tells the agent to retry later.
- Title search sends `q` to `/users/{id}/items/search` (documented only for
  Global Selling) and always filters titles itself.
- Only Brazil's authorization page is registered.

## Develop

```bash
cd plugins/core/mercado-livre/mcp && npm install --ignore-scripts   # mcp deps (gitignored)
npm run build --workspace=plugins/core/mercado-livre                  # from the repo root
npm run test  --workspace=plugins/core/mercado-livre                  # mocked HTTP, no account needed
```

`mcp/` is plain CommonJS with its own `package.json`.

## API docs used

- Auth: https://developers.mercadolivre.com.br/pt-br/autenticacao-e-autorizacao
- Orders: https://developers.mercadolivre.com.br/pt-br/gerenciamento-de-vendas
- Packs: https://developers.mercadolivre.com.br/pt-br/gestao-packs
- Shipments: https://developers.mercadolivre.com.br/pt-br/gerenciamento-de-envios
- Questions: https://developers.mercadolivre.com.br/pt-br/gerenciamento-perguntas-respostas
- Items: https://developers.mercadolivre.com.br/pt-br/itens-e-buscas, `/descricao-de-produtos`
- Claims: https://developers.mercadolivre.com.br/pt-br/gerenciar-reclamacoes
- Returns: https://developers.mercadolivre.com.br/pt-br/gerenciar-devolucoes
- Messages: https://developers.mercadolivre.com.br/pt-br/mensagens-post-venda,
  `/mensagens-bloqueadas`, `/motivos-para-se-comunicar`, `/mensagens-pendentes`
- Notifications: https://developers.mercadolivre.com.br/pt-br/produto-receba-notificacoes
