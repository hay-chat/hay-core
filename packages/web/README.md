# @hay-chat/web

Add the [Hay](https://hay.chat) chat to a website or web app from your own code, with TypeScript
types. No dependencies. ES module: use `import`.

It loads the same chat as the script tag from the dashboard, from your Hay server, so the chat
stays up to date without a new release of this package.

## Install

```bash
npm install @hay-chat/web
```

## Use

```ts
import { init, addContext } from "@hay-chat/web";

init({
  organizationId: "YOUR_ORG_ID",
  baseUrl: "https://hay.example.com",
});

// Anywhere in your app, before or after the chat has loaded.
addContext("plan", "pro");
```

`organizationId` and `baseUrl` are the two values in the snippet under Channels > Webchat > Install
in the dashboard. Use either this package or that script tag, not both: `init` loads the chat for
you.

Call `init` once, in the browser. The chat reads its options when it loads, so a second call
changes nothing. On the server (Next.js, Nuxt, Remix...) `init` and every other function do
nothing, so call it from code that runs in the browser:

```tsx
// React
useEffect(() => {
  init({ organizationId: "YOUR_ORG_ID", baseUrl: "https://hay.example.com" });
}, []);
```

`init` returns a promise that resolves when the chat's script has run, and rejects if it could not
be loaded (for example when a content blocker stops it). After a rejection you can call `init`
again.

## Options

`init` takes every option of the script tag: colours, position, language, the signed-in customer,
consent mode and so on. Your editor lists them from the `HayChatConfig` type, and the
[Webchat Embed Reference](https://hay.chat/docs/technical/webchat-embed/) describes each one.
An option you leave out uses the value from the dashboard.

For a signed-in customer, spread what `signCustomerIdentity` from `@hay-chat/server-sdk` returned on
your server into the options. The signature expires (1 hour by default), so in an app that stays
open add `refreshCustomerIdentity`, a function that fetches a fresh identity from your server:

```ts
init({
  organizationId: "YOUR_ORG_ID",
  baseUrl: "https://hay.example.com",
  ...identity, // customerExternalId, customerExternalIdExpiresAt, customerExternalIdSignature
  refreshCustomerIdentity: () => fetch("/api/hay-identity").then((response) => response.json()),
});
```

## Functions

Each one can be called before the chat has loaded: the call runs once it has.

| Function                                      | What it does                                                                                                     |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `addContext(key, value)`                      | Add or update public context the AI can read.                                                                    |
| `addPrivateContext(values)`                   | Hand plugins private values, such as a bearer token, that the AI never sees.                                     |
| `setCustomer(identity)`                       | Replace the signed-in customer with a freshly signed identity, or pass `null` after a logout.                    |
| `grantConsent()` / `revokeConsent()`          | Give or withdraw consent for device storage, for example from a cookie banner.                                   |
| `setTeaserMessage(message)`                   | Show or replace the message next to the chat button. An empty string removes it.                                 |
| `registerTool(tool)` / `unregisterTool(name)` | Register a page tool the AI may call in this browser. Needs **Allow page actions** in the dashboard.             |
| `highlight(target, label?)`                   | Draw the AI highlight around an element while a page tool acts on it. Returns `false` until the chat has loaded. |
| `open()` / `close()`                          | Only with the `embedded` option: show or hide the chat.                                                          |

Without the `embedded` option the visitor opens and closes the chat with its button; `open()` and
`close()` do nothing.

To attach secrets or trusted context from your backend, use
[`@hay-chat/server-sdk`](https://www.npmjs.com/package/@hay-chat/server-sdk) together with the
`onConversationStarted` option.

## Releasing (maintainers)

`.github/workflows/publish-web.yml` publishes when a tag named `web-v<version>` is pushed. It uses
npm trusted publishing, so there is no npm token.

1. Bump `version` in `package.json` and in the `packages/web` entry of the root
   `package-lock.json` on a branch, and merge the PR into `master`.
2. Tag the merge commit on `master` and push the tag: `git tag web-v0.1.1 && git push origin web-v0.1.1`.
3. Check it: `npm view @hay-chat/web version`.

The first version is published by hand (`npm login`, then `npm publish` in this folder), because
npm only accepts a trusted publisher on a package that exists. Then add it:
`npm trust github @hay-chat/web --file publish-web.yml --repository hay-chat/hay-core --allow-publish --allow-stage-publish`.

The types in `src/types.ts` mirror the widget's (`webchat/src/types/index.ts`). A test fails when
an option or method is added to the widget and not here.
