# Hay Plugin SDK

A TypeScript SDK for building plugins that extend [Hay](https://hay.ai)'s capabilities with support for the [Model Context Protocol (MCP)](https://modelcontextprotocol.io).

## Overview

The Hay Plugin SDK provides:

- **Type-safe plugin development** with full TypeScript support
- **Lifecycle hooks** for initialization, configuration, authentication, and shutdown
- **MCP integration** for connecting AI models with external tools and data sources
- **OAuth2 & API Key authentication** with automatic credential management
- **Dynamic configuration** with environment variable fallback
- **HTTP routes** for custom API endpoints
- **UI extensions** for embedding custom interfaces in the Hay dashboard

## Quick Start

### Installation

```bash
npm install @hay/plugin-sdk
```

### Basic Plugin Example

```typescript
import { defineHayPlugin } from "@hay/plugin-sdk";

export default defineHayPlugin({
  // Global initialization - runs once when plugin loads
  async onInitialize(ctx) {
    ctx.logger.info("Plugin initializing...");

    // Register configuration fields
    ctx.register.config({
      apiKey: ctx.config.field("string", {
        label: "API Key",
        description: "Your service API key",
        required: true,
        secret: true,
      }),
    });

    // Register OAuth2 authentication
    ctx.register.auth.oauth2({
      id: "oauth",
      label: "OAuth Login",
      authorizationUrl: "https://api.example.com/oauth/authorize",
      tokenUrl: "https://api.example.com/oauth/token",
      scopes: ["read", "write"],
    });

    // Register a custom HTTP route
    ctx.register.route("/webhook", "POST", async (req, res) => {
      res.json({ received: true });
    });
  },

  // Organization-specific startup - runs for each org
  async onStart(ctx) {
    ctx.logger.info(`Starting for org: ${ctx.org.id}`);

    // Get configuration values
    const apiKey = ctx.config.get("apiKey");

    // Get authentication credentials
    const auth = ctx.auth.get();
    if (auth) {
      ctx.logger.info(`Authenticated via: ${auth.methodId}`);
    }

    // Start an MCP server
    const mcp = await ctx.mcp.startLocal(async () => {
      const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
      const server = new Server({ name: "my-plugin", version: "1.0.0" }, {});

      // Register MCP tools, resources, prompts here...

      return server;
    });

    ctx.logger.info("MCP server started", { transport: mcp.transport });
  },

  // Validate authentication credentials
  async onValidateAuth(ctx) {
    const auth = ctx.auth.get();
    if (!auth) {
      throw new Error("No authentication configured");
    }

    // Validate credentials with external API
    const isValid = await validateCredentials(auth.credentials);
    if (!isValid) {
      throw new Error("Invalid credentials");
    }
  },

  // Handle configuration updates
  async onConfigUpdate(ctx) {
    const apiKey = ctx.config.get("apiKey");
    ctx.logger.info("Configuration updated");
  },

  // Cleanup on shutdown
  async onDisable(ctx) {
    ctx.logger.info("Plugin shutting down...");
    // MCP servers are automatically stopped
  },
});
```

### Package.json Configuration

Add a `hay-plugin` section to your `package.json`:

```json
{
  "name": "my-hay-plugin",
  "version": "1.0.0",
  "type": "module",
  "main": "dist/index.js",
  "hay-plugin": {
    "name": "My Plugin",
    "version": "1.0.0",
    "description": "A plugin that does amazing things",
    "author": "Your Name",
    "capabilities": ["mcp-connector"],
    "environment": {
      "allow": ["MY_SERVICE_API_KEY", "NODE_ENV"]
    }
  }
}
```

## Architecture

### Plugin Lifecycle

1. **onInitialize (Global)** - Runs once when plugin loads
   - Register configuration schema
   - Register authentication methods
   - Register HTTP routes
   - Register UI extensions
   - **Cannot access runtime config or org data**

2. **onStart (Per-Organization)** - Runs for each organization
   - Access configuration values
   - Access authentication credentials
   - Start MCP servers
   - Initialize org-specific resources

3. **onValidateAuth (Per-Organization)** - Triggered when auth credentials change
   - Validate credentials with external services
   - Throw error if invalid

4. **onConfigUpdate (Per-Organization)** - Triggered when config changes
   - React to configuration changes
   - Update internal state

5. **onDisable (Per-Organization)** - Runs when plugin is disabled or worker stops
   - Cleanup resources
   - MCP servers are automatically stopped

### Context Separation

The SDK enforces strict separation between **global** and **organization runtime** contexts:

#### Global Context (onInitialize)

- Used for **registration** and **schema definition**
- Available: `register`, `config.field()`, `logger`
- **Cannot** access runtime config values or org data
- Runs once per plugin load

#### Organization Runtime Context (onStart, onValidateAuth, onConfigUpdate, onDisable)

- Used for **runtime operations**
- Available: `org`, `config.get()`, `auth.get()`, `mcp`, `logger`
- **Cannot** register new config fields or auth methods
- Runs once per organization

## Core APIs

### defineHayPlugin(definition)

Define a plugin with lifecycle hooks.

```typescript
export default defineHayPlugin({
  onInitialize: async (ctx: HayGlobalContext) => {
    /* ... */
  },
  onStart: async (ctx: HayStartContext) => {
    /* ... */
  },
  onValidateAuth: async (ctx: HayAuthValidationContext) => {
    /* ... */
  },
  onConfigUpdate: async (ctx: HayConfigUpdateContext) => {
    /* ... */
  },
  onDisable: async (ctx: HayDisableContext) => {
    /* ... */
  },
});
```

### HayGlobalContext

Available in `onInitialize` hook.

#### register.config(schema)

Register configuration fields:

```typescript
ctx.register.config({
  apiKey: ctx.config.field("string", {
    label: "API Key",
    description: "Your service API key",
    required: true,
    secret: true,
    env: "MY_SERVICE_API_KEY", // Optional env var fallback
  }),
  maxRetries: ctx.config.field("number", {
    label: "Max Retries",
    default: 3,
  }),
  enableFeature: ctx.config.field("boolean", {
    label: "Enable Feature",
    default: false,
  }),
});
```

#### register.auth.apiKey(options)

Register API Key authentication:

```typescript
ctx.register.auth.apiKey({
  id: "api-key",
  label: "API Key",
  fields: {
    apiKey: ctx.config.field("string", {
      label: "API Key",
      required: true,
      secret: true,
    }),
  },
});
```

#### register.auth.oauth2(options)

Register OAuth2 authentication:

```typescript
ctx.register.auth.oauth2({
  id: "oauth",
  label: "OAuth Login",
  authorizationUrl: "https://api.example.com/oauth/authorize",
  tokenUrl: "https://api.example.com/oauth/token",
  scopes: ["read", "write"],
  clientIdEnv: "MY_PLUGIN_CLIENT_ID",
  clientSecretEnv: "MY_PLUGIN_CLIENT_SECRET",
});
```

Providers that depart from OAuth 2.0 declare the difference; every option is optional and
defaults to the standard behaviour (see `OAuth2AuthOptions` in `types/auth.ts`):

| Option | Default | For providers that |
|---|---|---|
| `clientIdParam` | `"client_id"` | name the client id differently on the authorize URL (`"client_key"`) |
| `redirectUriTrailingSlash` | `false` | require the redirect URI to end with `/` |
| `codeParam` | `"code"` | name the code differently in the code exchange (`"auth_code"`) |
| `tokenRequestFormat` | `"form"` | take the code exchange and the refresh as JSON (`"json"`) |
| `tokenEndpointAuth` | `"body"` | take the client credentials only as HTTP Basic (`"basic"`), or as two named headers (`{ type: "headers", idHeader: "X_CLIENT_ID", secretHeader: "X_CLIENT_SECRET" }`) |
| `tokenRequestHeaders` | none | need extra headers on the code exchange and the refresh |
| `tokenRequestEnvHeaders` | none | need a header whose value is a secret the Hay server holds, e.g. an app-owner token: `{ Authorization: { env: "MY_PLUGIN_OWNER_TOKEN", prefix: "Bearer " } }` |
| `tokenResponse` | top level | wrap the tokens: `{ dataPath: "data", errorCodePath: "code" }` reads them from `data` and fails on a non-zero `code` |
| `refreshTokenUrl` | `tokenUrl` | refresh at another endpoint |
| `tokenHostFromCallbackParam` | none | run one accounts server per region and name the user's on the callback (`"accounts-server"`) |

Scalar fields of the token response other than the standard ones (an account or store id) are
kept in the stored credentials under the provider's name. An `expires_in` sent as a string of
digits (`"3600"`) is read as a number.

**`tokenRequestEnvHeaders`**: the platform reads the variable when it calls the token endpoint;
the value never reaches the plugin's code or config. The variable must be in `hay-plugin.env` and
the token endpoint's host in `hay-plugin.oauthHosts`, or the connect fails without calling the
provider (it also fails when the variable is not set). Core's own secrets and, for plugins that
are not shipped with Hay, any secret-looking variable are never readable. `Authorization` may be
declared here unless `tokenEndpointAuth` is `"basic"`.

**`tokenHostFromCallbackParam`**: when the callback carries that query parameter, its value must
be a bare `https://host` origin whose host is listed in `hay-plugin.oauthHosts`; the code exchange
and every later refresh then go to that origin, on the path of `tokenUrl` (or `refreshTokenUrl`).
Any other value fails the connect. Without the parameter the declared URLs are used.
`tokenExchange` and `tokenRefresh` URLs are not changed.

```json
"hay-plugin": { "oauthHosts": ["accounts.example.com", "accounts.example.eu"] }
```

#### register.webhookRouting(descriptor)

For a provider that sends every organization's events to one URL, declare how the platform
verifies, routes and deduplicates them (see `WebhookRoutingDescriptor` in
`types/webhook-routing.ts`):

```typescript
ctx.register.webhookRouting({
  // t=<unix seconds>,s=<hex HMAC-SHA256 of "{t}.{raw body}">
  signature: {
    header: "x-signature",
    format: "sha256-hmac-timestamped",
    signatureKey: "s", // default "v1"
    secretEnv: "MY_PLUGIN_CLIENT_SECRET",
  },
  routeKeyPath: { itemsPath: ".", keyPath: "account_id" },
  dedupe: { source: "raw-body", windowSeconds: 86400 },
  ack: "after-forward",
});
```

`ack` says when the provider is answered:

- `"immediate"` (default): 200 as soon as the delivery is verified and routed; it is forwarded to
  the organization's worker afterwards. If the worker fails, the event is lost unless the provider
  re-sends it by itself.
- `"after-forward"`: 200 only when every routed worker accepted the delivery. If one fails or
  times out, the platform answers 503 with `Retry-After` and releases the dedupe claim of the
  organizations that failed, so the provider's retry is accepted. Use it for providers that retry
  a non-2xx answer. The `/webhook` route must answer quickly and with a non-2xx status when it
  could not take the event; declare `dedupe` when one delivery can reach several organizations,
  so those that took it skip the retry.

#### register.route(path, method, handler)

Register a custom HTTP route:

```typescript
ctx.register.route("/webhook", "POST", async (req, res) => {
  const payload = req.body;
  // Handle webhook
  res.json({ success: true });
});
```

Only routes registered with `{ public: true }` are reachable through Hay's public plugin URL. Use it for provider callbacks, and authenticate the caller in the handler:

```typescript
ctx.register.route("POST", "/webhook", { public: true }, async (req, res) => {
  // Verify the provider's signature, then handle the event
});
```

#### register.ui.page(page)

Register a UI page (a Vue component built into the plugin's UI bundle):

```typescript
ctx.register.ui.page({
  id: "setup-guide",
  title: "Setup Guide",
  component: "./components/settings/AfterSettings.vue",
  slot: "after-settings",
});
```

### HayStartContext

Available in `onStart`, `onValidateAuth`, `onConfigUpdate`, `onDisable` hooks.

#### org

Access organization information:

```typescript
const orgId = ctx.org.id;
const orgName = ctx.org.name;
```

#### config.get(key)

Get configuration value with org config → env var fallback:

```typescript
const apiKey = ctx.config.get("apiKey"); // string
const maxRetries = ctx.config.get("maxRetries"); // number
```

#### config.getOptional(key)

Get optional configuration value:

```typescript
const webhookUrl = ctx.config.getOptional("webhookUrl"); // string | null
```

#### config.keys()

Get all available config keys:

```typescript
const keys = ctx.config.keys(); // string[]
```

#### auth.get()

Get authentication state:

```typescript
const auth = ctx.auth.get();
if (auth) {
  console.log(auth.methodId); // 'oauth' | 'api-key'
  console.log(auth.credentials); // Record<string, any>
}
```

#### mcp.startLocal(initializer)

Start a local MCP server:

```typescript
const mcp = await ctx.mcp.startLocal(async () => {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const server = new Server({ name: "my-plugin", version: "1.0.0" }, { capabilities: {} });

  // Register tools, resources, prompts...
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "get-data",
        description: "Fetch data from service",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }));

  return server;
});
```

#### mcp.startLocalStdio(options)

Run a bundled MCP server as a child process that talks over stdin/stdout:

```typescript
await ctx.mcp.startLocalStdio({
  id: "my-service-mcp",
  command: "node",
  args: ["index.js"],
  cwd: "./mcp",
  env: { MY_SERVICE_API_KEY: ctx.config.get<string>("apiKey") },
});
```

#### mcp.startExternal(options)

Connect to an MCP server the provider hosts:

```typescript
await ctx.mcp.startExternal({
  id: "my-service-mcp",
  url: "https://mcp.example.com",
  authHeaders: { Authorization: `Bearer ${ctx.config.get<string>("apiKey")}` },
});
```

#### OAuth tokens: pass `env` / `authHeaders` as a function

Core refreshes OAuth access tokens while the worker runs (a worker can live 20 hours, a token
often less than one). An object is read once, at start, so it would keep the first token. Pass a
function that reads `ctx.auth` / `ctx.config` inside it: the SDK calls it before every request.
For `startLocalStdio` it starts a new process when the result changed (the old one finishes its
in-flight calls first); for `startExternal` it sends the new headers.

```typescript
await ctx.mcp.startLocalStdio({
  id: "my-service-mcp",
  command: "node",
  args: ["index.js"],
  cwd: "./mcp",
  env: () => ({
    MY_SERVICE_ACCESS_TOKEN: String(ctx.auth.get()?.credentials.accessToken ?? ""),
  }),
});

await ctx.mcp.startExternal({
  id: "my-service-mcp",
  url: "https://mcp.example.com",
  authHeaders: () => ({
    Authorization: `Bearer ${String(ctx.auth.get()?.credentials.accessToken ?? "")}`,
  }),
});
```

Keep the function cheap and free of side effects, and return the same values while nothing
changed: any difference restarts the stdio server.

#### logger

Log messages with context:

```typescript
ctx.logger.debug("Debug message", { key: "value" });
ctx.logger.info("Info message");
ctx.logger.warn("Warning message");
ctx.logger.error("Error message", { error: err });
```

## Configuration System

### Field Types

- `string` - Text values
- `number` - Numeric values
- `boolean` - True/false values
- `json` - JSON objects/arrays

### Field Options

```typescript
ctx.config.field("string", {
  label: "Display Name", // UI label
  description: "Help text", // UI description
  required: true, // Is required?
  secret: true, // Mask in UI?
  default: "default-value", // Default value
  env: "ENV_VAR_NAME", // Env var fallback
  validation: {
    min: 1, // Min value (number)
    max: 100, // Max value (number)
    pattern: "^[a-z]+$", // Regex pattern (string)
    enum: ["opt1", "opt2"], // Allowed values
  },
});
```

### Resolution Pipeline

When accessing config values via `ctx.config.get(key)`:

1. Check organization-specific config (from Hay Core)
2. Fall back to environment variable (if `env` specified)
3. Fall back to `default` value
4. Throw error if `required` and not found

## Authentication System

### API Key Authentication

Simple key-based authentication:

```typescript
ctx.register.auth.apiKey({
  id: "api-key",
  label: "API Key",
  fields: {
    apiKey: ctx.config.field("string", {
      label: "API Key",
      required: true,
      secret: true,
    }),
  },
});
```

Access credentials:

```typescript
const auth = ctx.auth.get();
if (auth?.methodId === "api-key") {
  const apiKey = auth.credentials.apiKey;
}
```

### OAuth2 Authentication

OAuth2 flow with automatic token management:

```typescript
ctx.register.auth.oauth2({
  id: "oauth",
  label: "OAuth Login",
  authorizationUrl: "https://api.example.com/oauth/authorize",
  tokenUrl: "https://api.example.com/oauth/token",
  scopes: ["read", "write"],
  clientIdEnv: "MY_PLUGIN_CLIENT_ID",
  clientSecretEnv: "MY_PLUGIN_CLIENT_SECRET",
});
```

Access credentials:

```typescript
const auth = ctx.auth.get();
if (auth?.methodId === "oauth") {
  const accessToken = auth.credentials.access_token;
  const refreshToken = auth.credentials.refresh_token;
}
```

## MCP Integration

### Local MCP Server

Start an MCP server in the same process:

```typescript
const mcp = await ctx.mcp.startLocal(async () => {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const server = new Server(
    { name: 'my-plugin', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  // Register tools
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // Handle tool calls
  });

  return server;
});

console.log(mcp.transport); // 'stdio'
```

### Stdio and hosted MCP servers

See `mcp.startLocalStdio(options)` and `mcp.startExternal(options)` above. With OAuth, pass `env` /
`authHeaders` as a function so a refreshed token reaches the server.

### Tool errors (`@hay/plugin-sdk/tool-errors`)

A failed tool call should tell the agent _why_ in a form it can act on: a business
refusal ("already shipped") is not an outage, and an outage is not a broken
connection. Throw a `ToolError` and return `toolErrorResult(err)`; the MCP error
text becomes JSON `{ code, retryable, message, details? }`.

| code               | retryable | meaning                                                                      |
| ------------------ | --------- | ---------------------------------------------------------------------------- |
| `BAD_INPUT`        | no        | Missing or invalid arguments                                                 |
| `NOT_FOUND`        | no        | The order, customer or item doesn't exist                                    |
| `PRECONDITION`     | no        | A business rule refused it (e.g. already shipped)                            |
| `PROVIDER_REFUSED` | no        | The platform rejected the request                                            |
| `AUTH_FAILED`      | no        | Credentials expired, revoked or wrong: reconnect                             |
| `SCOPE_MISSING`    | no        | The connection lacks a permission: reconnect with access                     |
| `RATE_LIMITED`     | yes       | Throttled; retry later                                                       |
| `PROVIDER_DOWN`    | yes       | The platform failed on a read; retry later                                   |
| `OUTCOME_UNKNOWN`  | no        | A write failed in a way that may still have applied: check before retrying   |
| `NEEDS_APPROVAL`   | no        | Above the merchant's cap: core holds it for a person (capped tools only)     |
| `INTERNAL`         | no        | The plugin failed or is misconfigured (also the fallback for uncoded errors) |

The module is dependency-free CommonJS so local MCP servers (CommonJS scripts) can
`require()` it; ESM can `import` it. Declare `"@hay/plugin-sdk": "file:../../../../packages/plugin-sdk"`
in the MCP server's own `package.json`.

```js
const { toolError, toolErrorResult, codeForHttpStatus } = require("@hay/plugin-sdk/tool-errors");

server.tool("store_cancel_order", "…", shape, async (args) => {
  try {
    const order = await getOrder(args.order_id);
    if (order.shipped) {
      throw toolError("PRECONDITION", `Order ${order.number} has already shipped.`, {
        details: { reason: "ALREADY_SHIPPED" },
      });
    }
    // …
  } catch (err) {
    return toolErrorResult(err);
  }
});
```

In the HTTP client, decide idempotency once per request: retry 429 for any method,
retry 5xx and network errors only for reads, and turn a failed write into
`OUTCOME_UNKNOWN` (`codeForHttpStatus(status, { idempotent })`,
`codeForNetworkFailure({ idempotent })`). See `plugins/core/shopify/mcp/lib/client.js`
and `plugins/core/woocommerce/mcp/lib/client.js`.

### Tool progress labels (`label` / `doneLabel`)

While the AI runs a tool, the webchat replaces its typing dots with a progress line,
then keeps a short "done" line above the answer. A tool definition can name both
(optional, under 80 characters, written for the shopper, in sentence case):

| field       | shown                       | example                 |
| ----------- | --------------------------- | ----------------------- |
| `label`     | while the tool runs         | `Looking up your order` |
| `doneLabel` | once it finished (with a ✓) | `Checked your order`    |

Without them the widget says "Working on it…" and "Done". Tools listed as plain
objects (an in-process server's `listTools()`) set `label` / `doneLabel` on the tool.
MCP SDK servers only send standard fields in `tools/list`, so they set the same in
the tool's `_meta` (`ToolActivityLabels` / `ToolActivityLabelsMeta` in
`@hay/plugin-sdk/types`):

```js
server.registerTool(
  "store_get_order",
  {
    description: "…",
    inputSchema: shape,
    _meta: {
      "chat.hay/label": "Looking up your order",
      "chat.hay/doneLabel": "Checked your order",
    },
  },
  handler,
);
```

Core reads them from the tool cache (refreshed when the worker starts), so a change
shows after the plugin restarts.

### Values the AI never sees (`x-hay-secret`, `x-hay-private-context`)

A tool that calls the customer's own API on behalf of the signed-in user needs their token,
and the AI must never see it. Mark an input property with the key of the stored value and
core fills it when the tool runs:

```json
{
  "type": "object",
  "required": ["orderId", "bearerToken"],
  "properties": {
    "orderId": { "type": "string" },
    "bearerToken": { "type": "string", "x-hay-private-context": "bearerToken" }
  }
}
```

| Marker | Filled from | Trust |
| --- | --- | --- |
| `"x-hay-secret": "<key>"` | Only what the customer's server set with `addSecrets` | The visitor cannot supply it |
| `"x-hay-private-context": "<key>"` | `addSecrets`, or else `HayChat.addPrivateContext` on the page or the React Native `privateContext` prop | **Anyone can send any value: your API must validate it** |

- Use `x-hay-private-context` only for something your API verifies itself, such as a signed
  bearer token. Never use it for a plain user id.
- The AI is not shown the property (`required` included) and any value it sends is dropped.
- When nothing is stored under the key, the property is left out of the call. Handle that in
  the tool, for example by saying the customer has to sign in.
- Core removes exact copies of a filled value (8 characters or more) from the result and from
  errors. Still, do not log, store or return it.

### Files the customer sent (`x-hay-attachments`)

A tool that creates a bug report or a ticket can receive what the customer attached in
the chat, such as a screenshot. Mark one input property with `"x-hay-attachments": true`
and core fills it when the tool runs:

```json
{
  "type": "object",
  "required": ["title"],
  "properties": {
    "title": { "type": "string" },
    "screenshots": { "type": "array", "x-hay-attachments": true }
  }
}
```

With a Zod 4 schema in an MCP SDK server, add the keyword with `.meta`:
`screenshots: z.array(z.any()).optional().meta({ "x-hay-attachments": true })`.

The value is an array (empty when the customer sent nothing), newest file first, at most 5:

```json
[
  {
    "id": "…",
    "name": "screen.png",
    "type": "image/png",
    "size": 48213,
    "url": "https://…/v1/media/<id>?expires=…&sig=…"
  }
]
```

- Only files the **customer** sent in this conversation, stored in Hay. Images withheld
  for privacy (ID documents, payment cards), files whose analysis or virus scan has not
  finished, and anything from another conversation never appear. `type` is an image type
  or `application/pdf`: filter on it if you only want images.
- Core always sets the property; whatever the AI sends for it is discarded. The AI is
  not shown the property (it is removed from the schema, `required` included) and its
  description says the customer's files are attached automatically, so a marked property
  may be `required` and the AI never has to fill it. Say in the tool description what
  the files are used for.
- `url` is a bearer link: anyone holding it can open the file until it expires in **one
  hour**. Do not log it, store it, or return it in the tool result (core strips signatures
  from results anyway). To keep a file, download it during the call and upload it to the
  customer's system; do not store the link. An approved action that runs later gets fresh links.
- Reaching the link: if you pass `url` to the customer's API and it fetches the file,
  nothing else is needed. If your worker downloads it, an isolated worker has no route to
  Hay's public address: fetch it through `HAY_API_URL` instead, keeping the path and
  query (`${HAY_API_URL}/v1/media/<id>?expires=…&sig=…`; `attachmentSource` in
  `plugins/core/email-channel/src/deliver.ts` does this). The download is allowed only for
  that exact signed form. Your own host must be in `hay-plugin.network.egress` as usual.

## HTTP Routes

Register custom API endpoints:

```typescript
ctx.register.route("/webhook", "POST", async (req, res) => {
  const payload = req.body;

  // Process webhook
  await processWebhook(payload);

  res.json({ success: true });
});

ctx.register.route("/health", "GET", async (req, res) => {
  res.json({ status: "ok" });
});
```

Routes are accessible at:

```
http://localhost:<port>/<path>
```

## UI Pages

Register Vue components to extend the Hay dashboard. Components are built into the
plugin's UI bundle (`vite.config.ui.ts`) and loaded dynamically by the dashboard:

```typescript
ctx.register.ui.page({
  id: "setup-guide",
  title: "Setup Guide",
  component: "./components/settings/AfterSettings.vue",
  slot: "after-settings",
  icon: "book",
});
```

Supported slots:

- `after-settings` - Below the plugin settings form
- `before-settings` - Above the plugin settings form
- `standalone` - Own route/page (default)

## Runner Usage

The runner is used by Hay Core to execute plugins in isolated worker processes.

### Command Line

```bash
HAY_WORKER_SECRET=<random secret> node runner/index.js \
  --plugin-path ./examples/stripe \
  --org-id org_123 \
  --port 3100 \
  --mode production
```

The worker listens on `127.0.0.1` only. In production mode it requires
`HAY_WORKER_SECRET` (core mints one per worker) and rejects any request that
does not send it in the `x-hay-worker-secret` header. Test mode runs without it.

### Options

- `--plugin-path` - Path to plugin directory
- `--org-id` - Organization ID
- `--port` - HTTP server port
- `--mode` - `production` or `test` (default: production)

### Environment Variables

#### Production Mode

```bash
# Non-secret organization settings (JSON)
HAY_ORG_SETTINGS='{"org":{"id":"org_1"},"config":{"maxRetries":5},"authMethodId":"apiKey"}'

# Core's plugin API, used to pull the credentials the manifest declares
HAY_API_URL=http://127.0.0.1:3001
HAY_API_TOKEN=<plugin API token>
```

Secrets are never in the environment. A secret config field and the connected account's
credentials are listed in the manifest under `credentials`, each bound to a capability (which
must also be declared, together with `credentials`); the runner pulls them from core at start
and again before an access token expires, and `ctx.config` / `ctx.auth` read them as usual.
Core never delivers a refresh token.

#### Test Mode

Uses mock data for standalone testing without Hay Core.

### Metadata Endpoint

The runner exposes a `/metadata` endpoint that returns plugin metadata:

```bash
curl http://127.0.0.1:3100/metadata
```

Response:

```json
{
  "configSchema": {
    "apiKey": {
      "type": "string",
      "label": "API Key",
      "required": true,
      "secret": true
    }
  },
  "authMethods": [
    {
      "type": "oauth2",
      "id": "oauth",
      "label": "OAuth Login",
      "authorizationUrl": "https://api.example.com/oauth/authorize",
      "tokenUrl": "https://api.example.com/oauth/token",
      "scopes": ["read", "write"]
    }
  ],
  "routes": [
    { "path": "/webhook", "method": "POST" }
  ],
  "pages": [...],
  "mcp": {
    "local": [...],
    "external": [...]
  }
}
```

## Development

### Project Structure

```
plugin-sdk/
├── sdk/                    # SDK implementation
│   ├── index.ts           # Main exports
│   ├── factory.ts         # defineHayPlugin()
│   ├── logger.ts          # Logger implementation
│   ├── register.ts        # Registration APIs
│   ├── registry.ts        # Internal registries
│   ├── config-descriptor.ts  # Config field API
│   ├── config-runtime.ts  # Runtime config API
│   ├── auth-runtime.ts    # Runtime auth API
│   └── mcp-runtime.ts     # MCP management
├── runner/                 # Plugin runner
│   ├── index.ts           # Main entry point
│   ├── bootstrap.ts       # CLI argument parsing
│   ├── plugin-loader.ts   # Plugin loading
│   ├── global-context.ts  # Global context creation
│   ├── org-context.ts     # Org runtime context
│   ├── hook-executor.ts   # Hook orchestration
│   └── http-server.ts     # HTTP server setup
├── types/                  # Type definitions
│   ├── context.ts         # Context interfaces
│   ├── hooks.ts           # Hook signatures
│   ├── config.ts          # Config types
│   ├── auth.ts            # Auth types
│   └── manifest.ts        # Manifest types
├── examples/               # Example plugins
│   └── stripe/            # Stripe plugin example
└── README.md              # This file
```

### Building

```bash
cd plugin-sdk
npm install
npm run build
```

### Testing

```bash
npm test
```

### Running Examples

```bash
# Build example
cd examples/stripe
npm install
npm run build

# Run with mock data
cd ../..
node runner/index.js \
  --plugin-path ./examples/stripe \
  --org-id org_test \
  --port 3100 \
  --mode test
```

## Best Practices

### 1. Separate Global and Org Logic

```typescript
// ✅ Good: Register in onInitialize
async onInitialize(ctx) {
  ctx.register.config({
    apiKey: ctx.config.field('string', { required: true }),
  });
}

// ✅ Good: Access runtime values in onStart
async onStart(ctx) {
  const apiKey = ctx.config.get('apiKey');
  await initClient(apiKey);
}

// ❌ Bad: Don't access runtime values in onInitialize
async onInitialize(ctx) {
  const apiKey = ctx.config.get('apiKey'); // Error!
}
```

### 2. Validate Auth Properly

```typescript
async onValidateAuth(ctx) {
  const auth = ctx.auth.get();
  if (!auth) {
    throw new Error('Authentication required');
  }

  // Actually test the credentials
  try {
    await testCredentials(auth.credentials);
  } catch (err) {
    throw new Error(`Invalid credentials: ${err.message}`);
  }
}
```

### 3. Handle Errors Gracefully

```typescript
async onStart(ctx) {
  try {
    const mcp = await ctx.mcp.startLocal(async () => {
      // MCP setup
    });
  } catch (err) {
    ctx.logger.error('Failed to start MCP server', { error: err });
    throw err; // Re-throw to signal failure
  }
}
```

### 4. Use Environment Variables for Secrets

```typescript
// ❌ Bad: Hardcoded secrets
ctx.register.auth.oauth2({
  clientId: "hardcoded-client-id",
  clientSecret: "hardcoded-secret",
});

// ✅ Good: Environment variables
ctx.register.auth.oauth2({
  clientIdEnv: "MY_PLUGIN_CLIENT_ID",
  clientSecretEnv: "MY_PLUGIN_CLIENT_SECRET",
});
```

### 5. Cleanup Resources

```typescript
async onDisable(ctx) {
  ctx.logger.info('Cleaning up...');
  // MCP servers are automatically stopped
  // Close any other resources (connections, timers, etc.)
  await closeConnections();
}
```

## Examples

See [examples/stripe](examples/stripe/) for a complete plugin implementation demonstrating:

- Configuration management
- OAuth2 authentication
- API Key authentication fallback
- MCP server integration
- HTTP route registration
- UI extensions
- Error handling
- Logging

## Troubleshooting

### "Cannot call config.get() in onInitialize"

You're trying to access runtime config values in the global initialization hook. Use `ctx.config.field()` to define the schema in `onInitialize`, then access values with `ctx.config.get()` in `onStart` or other org runtime hooks.

### "Environment variable not allowed"

The environment variable you're trying to access is not in the `environment.allow` list in your `package.json` manifest. Add it to the allowlist:

```json
{
  "hay-plugin": {
    "environment": {
      "allow": ["MY_ENV_VAR"]
    }
  }
}
```

### "MCP server failed to start"

Check the logs for specific errors. Common issues:

- Missing dependencies
- Invalid MCP server initialization
- Port conflicts
- Permission issues

### "Authentication validation failed"

Ensure your `onValidateAuth` hook properly tests credentials with the external service. Don't just check if credentials exist—actually validate them.

## Reference Documentation

- **[docs/PLUGIN_API.md](../../docs/PLUGIN_API.md)** - Complete plugin API documentation
- **[docs/PLUGIN_QUICK_REFERENCE.md](../../docs/PLUGIN_QUICK_REFERENCE.md)** - Quick reference for plugin development

## Contributing

This is an internal SDK for Hay plugins. For questions or issues, contact the Hay team.

## License

Proprietary - © Hay AI
