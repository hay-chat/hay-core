# @hay-chat/server-sdk

Attach context and secrets to [Hay](https://hay.chat) conversations from your server. Node.js 18 or
newer, no dependencies. ES module: use `import`.

## Install

```bash
npm install @hay-chat/server-sdk
```

## Use

```js
import { Hay } from "@hay-chat/server-sdk";

const hay = new Hay({
  apiKey: process.env.HAY_API_KEY,
  organizationId: process.env.HAY_ORG_ID,
  baseUrl: process.env.HAY_BASE_URL,
});

// Never shown to the AI, only passed to tool calls. Replaces earlier secrets.
await hay.conversations.addSecrets(conversationId, { auth: user.accessToken });

// Readable by the AI. Merged into existing context.
await hay.conversations.addContext(conversationId, { plan: "pro" });

// Loaded in every new conversation of this customer.
await hay.customers.addContext("ext_usr_456", { name: "Sarah Chen" });
```

`organizationId` and `baseUrl` are the two values in the snippet under Channels > Webchat > Install
in the dashboard. `baseUrl` must be `https` (plain `http` is accepted for `localhost` only), and a
call that gets no answer within 30 seconds fails. Keep the API key on your server: never put it in
a web page or an app.

Each call throws if the API refuses it, with the status and the response in the message.

## Identify a signed-in customer in the webchat

The widget links a conversation to one of your customers only when your server signed that
customer's id. `signCustomerIdentity` returns the three fields the widget config takes:

```js
import { signCustomerIdentity } from "@hay-chat/server-sdk";

// On your server, for the signed-in user, on every page load.
const identity = signCustomerIdentity(process.env.HAY_IDENTITY_SECRET, user.id);
// { customerExternalId, customerExternalIdExpiresAt, customerExternalIdSignature }
```

```html
<script>
  window.HayChat = { config: { organizationId: "...", baseUrl: "...", ...identity } };
</script>
```

The signature works for 1 hour by default. Pass `{ expiresInSeconds }` for another lifetime, up to
24 hours (the server refuses anything longer). When it expires the visitor becomes anonymous again,
so for pages that stay open longer than the lifetime give the widget a `refreshCustomerIdentity`
function that fetches a fresh identity from your server, or call `window.HayChat.setCustomer(...)`.

The identity secret is under Channels > Webchat > Install in the dashboard. It is not the API key,
and like the API key it must stay on your server.

The earlier form, a signature of the id alone with no expiry, is deprecated. It still works until
you turn on "Require expiring signatures" next to the secret. To sign without this package:

```
key       = HMAC-SHA256(key: "hay-webchat-identity-v2", message: identitySecret)
signature = hex(HMAC-SHA256(key, expiresAt + "\n" + customerExternalId))
```

where `expiresAt` is Unix seconds written in decimal digits, also sent as
`customerExternalIdExpiresAt`.

Full guide: [Context API](https://hay.chat/docs/technical/context-api/).

## Releasing (maintainers)

`.github/workflows/publish-server-sdk.yml` publishes when a tag named `server-sdk-v<version>` is
pushed. It uses npm trusted publishing, so there is no npm token.

1. Bump `version` in `package.json` on a branch, run `npm install --package-lock-only` at the
   repository root, and merge the PR into `master`.
2. Tag the merge commit on `master` and push the tag: `git tag server-sdk-v0.1.1 && git push origin server-sdk-v0.1.1`.
3. Check it: `npm view @hay-chat/server-sdk version`.

The first version is published by hand (`npm login`, then `npm publish` in this folder), because
npm only accepts a trusted publisher on a package that exists. Then add it in the package's
settings on npmjs.com: repository `hay-chat/hay-core`, workflow `publish-server-sdk.yml`.
