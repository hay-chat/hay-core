# @hay-chat/react-native

The Hay chat for React Native and Expo apps. It shows the same chat your website has (same
assistant, settings, languages, forms, attachments and human handoff) inside your app.

## Install

```bash
npm install @hay-chat/react-native react-native-webview
```

With Expo, use `npx expo install react-native-webview` for the second package. It works in Expo Go
and in development builds; no native code of ours is involved.

## Use

```tsx
import { HayChat } from "@hay-chat/react-native";

export function SupportScreen({ navigation }) {
  return (
    <HayChat
      organizationId="YOUR_ORGANIZATION_ID"
      baseUrl="YOUR_HAY_API_URL"
      origin="https://shop.example.com"
      onClose={() => navigation.goBack()}
    />
  );
}
```

`organizationId` and `baseUrl` are the two values in the snippet under Channels > Webchat > Install
in the dashboard.
`origin` is one of the websites that page allows (your own site, if you listed none): the chat runs
as if it were on that site, so the same allowed-websites setting covers your app.

The chat fills the view you put it in: a screen, a modal, a bottom sheet. Give it the safe area and
keyboard handling you give your other screens.

### Signed-in customers

```tsx
<HayChat
  ...
  customer={{
    externalId: identity.customerExternalId,
    expiresAt: identity.customerExternalIdExpiresAt,
    signature: identity.customerExternalIdSignature,
  }}
/>
```

`identity` is what `signCustomerIdentity(identitySecret, user.id)` from `@hay-chat/server-sdk`
returned on your server; send it to the app with the rest of the user's profile. The identity secret
is under Channels > Webchat > Install > Signed-in customers. Never put it in the app: anything
shipped in an app can be read out of it.

The signature expires (after 1 hour by default, 24 hours at most). Fetch a fresh identity from your
server before it does, for example when the app comes back to the foreground, and pass it in the
same prop: a new `signature` and `expiresAt` for the same `externalId` update the running chat
without reloading it. With an expired or missing signature the visitor is anonymous. A `signature`
with no `expiresAt` (the HMAC of the id alone) is deprecated.

### Unread badge

Keep the chat mounted and hide it instead of unmounting it, and replies that arrive while it is
hidden are counted:

```tsx
<HayChat ... visible={isChatOpen} onClose={() => setChatOpen(false)} onUnreadChange={setUnread} />
```

This works while your app is running. There are no push notifications yet, so a reply that
arrives after the app is closed shows the next time the chat is opened.

### Props

| Prop | |
| --- | --- |
| `organizationId`, `baseUrl`, `origin` | Required, see above. |
| `customer` | `{ externalId, expiresAt, signature }` for a signed-in customer. |
| `context` | Non-sensitive facts for the assistant (plan, current screen, cart). |
| `privateContext` | Private values for your plugins, such as `{ bearerToken: token }`. See below. |
| `locale` | The chat's language, e.g. `"pt-br"`. Defaults to the device's. |
| `brandColor`, `themeMode` | Override the colour and light/dark theme from your settings. |
| `consent` | `"strict"` keeps conversations out of device storage until you allow it. |
| `visible` | `false` hides the chat but keeps it connected. |
| `onReady`, `onClose`, `onUnreadChange` | The chat is ready, was closed by the visitor, or has unread replies. |
| `onConversationStarted` | Called with `{ id }` on the visitor's first message. Return a promise to hold that message (up to 15 s) while your server attaches data with `@hay-chat/server-sdk`. |

Changing the customer's `externalId`, `context`, `locale` or the appearance props reloads the chat.
Changing `privateContext`, or the customer's `signature` and `expiresAt`, does not.

### Private context (signed-in user's token)

Pass a value your plugins need to call your own API, typically the signed-in user's bearer token:

```tsx
<HayChat ... privateContext={{ bearerToken: token }} />
```

A plugin can use it when it calls your API, in a tool property marked
`"x-hay-private-context": "bearerToken"`. The assistant never sees it: it is not part of
`context`, the prompt, the conversation or the logs, and the app keeps it in memory only (nothing
is written to device storage). When the token refreshes, pass the new value: it replaces the old
one in the running chat, which keeps its conversation and is not reloaded.

- String values only, up to 32 keys of 8,192 characters each. Anything else is ignored.
- Values you set on the server with `addSecrets` (`@hay-chat/server-sdk`) win over the same key
  from the app, and the app can never overwrite them.
- Removing a key from the prop does not clear it in the running chat. Pass a new value instead.
- **Being present is not proof of identity.** Anyone can send any value, so your API must validate
  the token itself. Never trust a plain value such as a user id.

## What it does not do yet

- Push notifications for replies while the app is closed.
- Page tools (`window.HayChat.registerTool`), which let the assistant act on a web page.
- Native iOS (Swift) and Android (Kotlin) packages.

## Releasing (maintainers)

Releases are published by `.github/workflows/publish-react-native.yml` when a tag named
`react-native-v<version>` is pushed. It uses npm trusted publishing (OIDC): there is no npm token,
and you do not need `npm login`.

1. **Bump the version** on a branch, from this folder:

   ```bash
   npm version patch --no-git-tag-version   # or minor / major
   ```

   This updates `package.json` and `package-lock.json`. Commit both.

2. **Check it locally** (the same checks `prepublishOnly` runs in CI):

   ```bash
   npm run typecheck && npm test && npm run build
   ```

3. **Open a PR and merge it** into `master`.

4. **Tag the merge commit on `master`** and push the tag. The tag must be `react-native-v` plus
   the exact version in `package.json`:

   ```bash
   git checkout master && git pull
   git tag react-native-v0.1.2
   git push origin react-native-v0.1.2
   ```

   Tag `master`, not your branch: the workflow publishes the code the tag points to.

5. **Watch the workflow**, then confirm npm has the new version:

   ```bash
   gh run watch "$(gh run list --workflow publish-react-native.yml --limit 1 --json databaseId -q '.[0].databaseId')"
   npm view @hay-chat/react-native version
   ```

6. **Update the docs** if the release changes props or behaviour: the
   [React Native SDK page](https://github.com/hay-chat/hay-docs/blob/main/technical/react-native-sdk.md)
   in `hay-docs`, which also lists the current version.

### When something goes wrong

- **Tag and version do not match**: the job fails before publishing. Delete the tag
  (`git push origin :refs/tags/react-native-v<version>` and `git tag -d react-native-v<version>`),
  fix the version or the tag, and push again.
- **Typecheck, tests or build fail**: `prepublishOnly` stops the publish. Fix it on a new PR, then
  delete and re-push the tag on the new `master` commit.
- **A bad version was published**: npm never accepts the same version twice. Bump again and
  release the fix; use `npm deprecate @hay-chat/react-native@<version> "<reason>"` for the bad one.
- **Trusted publishing is refused** (`404` or `ENEEDAUTH` in the Publish step): check the package's
  settings on npmjs.com still list repository `hay-chat/hay-core` and workflow
  `publish-react-native.yml`.

### First release (already done)

The package had to exist before a trusted publisher could be added, so 0.1.0 was published by hand
(`npm login`, then `npm publish --access public` here, as a member of the `@hay-chat` npm
organization), and the trusted publisher was added on npmjs.com afterwards.
