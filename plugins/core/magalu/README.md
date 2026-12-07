# Magalu (Hay.chat plugin)

Tools for a support agent working for a Magalu marketplace seller. Archetype A:
a local stdio MCP server in `mcp/` wraps the Magalu marketplace API
(`api.magalu.com`). Not a channel: SAC tickets do not arrive in Hay.chat as
conversations.

Customer docs: `docs/user-guide/integrations/magalu.md` (hay-docs).
API docs: https://developers.magalu.com/ (orders, SAC, development guide).

## Connect

OAuth 2.0 authorization code through ID Magalu, with Hay.chat's own client.
Its credentials come from the server env: `MAGALU_CLIENT_ID` and
`MAGALU_CLIENT_SECRET` (serverOnly config fields with an `env` fallback). When
they are unset the plugin page says connecting is unavailable.

- Consent page: `https://id.magalu.com/login` with `choose_tenants=true`, so the
  seller picks the store (legal entity) that grants access.
- Token endpoint: `https://id.magalu.com/oauth/token`, form-encoded grants
  (`authorization_code`, `refresh_token`), client credentials in the body. The
  docs show the code exchange as JSON; the endpoint parses both.
- Access tokens last at most 2 hours; core refreshes them and the worker passes
  the current one to the MCP server through the `env` function.
- Scopes requested on consent (on top of the client's `--scopes-default`):
  `open:order-order-seller:read`, `open:order-delivery-seller:read`,
  `open:tickets-seller:read`, `open:ticket-messages-seller:read`,
  `open:ticket-messages-seller:write`.

Client setup (IDM CLI, see "Criar e Configurar um Cliente"):
`./idm client create --audience "https://api.magalu.com" --redirect-uris "${API_URL}/oauth/callback" --scopes "<the five scopes>" …`
plus terms-of-use and privacy URLs, which the seller sees on the consent page.

@see https://developers.magalu.com/docs/first-steps/create-an-application/authentication-authorization
@see https://developers.magalu.com/docs/first-steps/create-an-application/create-application

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `magalu_find_orders` | read, customerData | Search the store's orders (number, status, purchase dates). Seller's team only. |
| `magalu_get_order` | read | An order with items, amounts, payments, deliveries, its SAC tickets and a supportSummary. |
| `magalu_track_delivery` | read | Each delivery: status, carrier, tracking link, ship-by/deliver-by, shipped/delivered dates, status history, stale flag. No address. |
| `magalu_list_tickets` | read, customerData | The store's SAC tickets, default waiting for the seller, soonest deadline first. Seller's team only. |
| `magalu_get_ticket` | read | A ticket by protocol, id or order number, with its messages. Customers see only the messages exchanged with them. |
| `magalu_answer_ticket` | other_write | Post the store's reply (to the customer or to Magalu's SAC) in an open ticket. Seller's team only. Never retried. |

Endpoints (all verified against the OpenAPI pages of developers.magalu.com):
`GET /seller/v1/orders`, `GET /seller/v1/orders/{code}`,
`GET /seller/v1/deliveries/{id}`, `GET /seller/v1/deliveries/{id}/histories`,
`GET /seller/v0/tickets`, `GET /seller/v0/tickets/{id}`,
`GET /seller/v0/tickets/{id}/messages`, `POST /seller/v0/tickets/{id}/messages`.
The Tracking API (`/logistics/v1/shippings/{id}/tracking`) is marked "available
soon" and is not used; tracking comes from the delivery record.

### Who may open an order or a ticket

Magalu gives the seller the buyer's email and phones on the order (and the
recipient's on each delivery), so `@hay/plugin-sdk/identity` applies: an order
or ticket opens for core's `staff` identity, for the customer core verified
(matching email/phone), or when the shopper gives the email/phone on the order.
A ticket is checked through its order. Errors never echo order or ticket data.
Customers never see the customer's document number, birth date or address, the
messages between Magalu and the seller, rejected messages or staff names.

Answering a ticket is staff-only: the reply is posted in the store's name and
stays on the store's record with Magalu, so a chat visitor can never trigger
it, verified or not. It is refused before Magalu is called. The tool refuses a
closed ticket, more than 3,000 characters, and emails or phone/WhatsApp
numbers (Magalu moderates "dados sensíveis"; its block rules are unpublished).
The POST is asynchronous (`202 { transaction_id }`); the agent is told to check
the ticket later rather than resend.

## MCP dependencies

`mcp/` declares `@modelcontextprotocol/sdk`, `zod` and `@hay/plugin-sdk`
(file link). Install them with `npm install --ignore-scripts` inside `mcp/`;
`mcp/node_modules` is gitignored, like every other core plugin's.

## Known limits

- Production only (`api.magalu.com`). The sandbox (`api-sandbox.magalu.com`) is
  separate and not wired.
- Only the Magalu sales channel; the API has no other channel yet.
- No tracking-code lookup beyond the delivery's tracking URL and status history.
- The agent cannot cancel orders, refund, approve returns, attach files or
  answer pre-sale questions/chat (Perguntas e Respostas, Chat APIs not wired).
- Ticket filters by type only support `shipping` and `cancellation` (API limit).
- Whether Magalu masks buyer emails for some sellers is not documented. If it
  does, identity matching by email fails closed (the order does not open) and
  the shopper's phone or the seller's team remain.
