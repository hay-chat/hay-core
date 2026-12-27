# Lessons

## Emailed links must not act on page load

- Failure mode: `/decline-invitation` declined in `onMounted`. Three invitations to one customer were declined within a minute of sending, most likely by their mail provider's link scanner, and disappeared from the pending list.
- Detection signal: invitations to several people at one company all `declined` seconds after `created_at`.
- Prevention rule: a page opened from an email only reads on load; anything that changes state waits for a click.

## Dashboard `Switch` binds `modelValue`, not `checked`

- Failure mode: `<Switch v-model:checked>` / `:checked` + `@update:checked` compile and render, but the switch never changes (PreChatFormBuilder could never be turned on).
- Detection signal: a switch that does not move when clicked; no error anywhere.
- Prevention rule: use `v-model` (or `:model-value` / `@update:model-value`) on `Switch`, or `<Input type="switch">`.

## Two-way watchers between a child draft and `v-model`

- Failure mode: a child that copies `modelValue` into a draft on change and emits a parsed copy of the draft on change loops forever ("Maximum recursive updates") once the parent echoes the value back as a new object.
- Detection signal: page freezes or Vue's recursive-update error after the first edit.
- Prevention rule: compare by value before copying in or emitting out.

## `srcdoc` iframes inherit the dashboard's CSP

- Failure mode: the webchat preview built its `srcdoc` with an inline `<script>` holding the config. In production the dashboard CSP (`script-src 'self' <hashes>`) is inherited by the frame, so the script was blocked; widget.js booted with no config (no preview mode, default settings, phone layout at 440px) and ignored every edit. Dev has no CSP, so it looked fine locally.
- Detection signal: "Executing inline script violates ... Content Security Policy" in the frame's console; preview works in dev but not in prod.
- Prevention rule: never put executable inline script in a `srcdoc`; pass data as a `<script type="application/json">` block. Test frames under the prod CSP (`dashboard/server/utils/security-headers.ts`).

## Parsing tenant content on the request thread

- Failure mode: help center article pages ran `marked` synchronously per request. A 40 KB crafted document took 11 s to parse, so one tenant could freeze the API for everyone by requesting its own article.
- Detection signal: an independent review timed the parser on adversarial input; tests with ordinary content were all fast.
- Prevention rule: any parser fed tenant content on a public path runs in a worker with a time limit (`processors/run-worker.ts`) and its output is cached by document version.

## `req.hostname` follows X-Forwarded-Host

- Failure mode: tenant selection used `req.hostname`. With `trust proxy` set, Express prefers `X-Forwarded-Host`, which many proxies pass through from the client, so a caller could choose which tenant (or the API) answered on any host.
- Detection signal: a request with a forged `X-Forwarded-Host` is answered by another tenant.
- Prevention rule: route by `req.headers.host` when the hostname decides tenancy or the security boundary.

## `repository.save(entity)` after a slow await writes stale columns back

- Failure mode: the domain check loaded a help center, awaited DNS for seconds, then saved the whole entity, which could restore `is_published` or a removed domain changed meanwhile.
- Detection signal: a setting changed during a domain check reverts after the check finishes.
- Prevention rule: after any slow await, write with `update(where, { only the columns this step owns })` and put the value that was checked in the `where`.

### Changed a provider's registered redirect URL while core still sent the old one
- **Failure mode**: PR #244 documented a new redirect URL (`/oauth/callback/<pluginId>`) for Nuvemshop, on the README's claim that the extra authorize params core appends "are ignored". Nuvemshop compares `redirect_uri` with the registered URL, so once the portal was changed every connect link answered "Erro ao carregar os dados".
- **Detection signal**: an authorize page that loads with `?state=` alone and errors with the full link; any plan that changes a registered redirect URL without changing what `getRedirectUri` sends.
- **Prevention**: the redirect URL registered with a provider and the `redirect_uri` core sends are one value; change them together (manifest `oauthProviderInstall`), and try the real authorize link on a test store before telling anyone to edit the provider's settings.

## Parallel `git fetch` into `FETCH_HEAD`

- Failure mode: several `git fetch origin <branch> && git worktree add ... FETCH_HEAD` run in parallel all checked out the same commit, because every fetch overwrites the one `FETCH_HEAD`. The wrong dependency versions were then inspected for four Dependabot branches.
- Detection signal: `git log -1` in each worktree shows the same subject; an installed package is at the old version on a branch that bumps it.
- Prevention rule: fetch into a named ref (`git fetch origin <branch>:refs/remotes/origin/<name>`) and check out that ref; confirm each worktree's HEAD against `git ls-remote` before trusting it.

## A required scope in the 401 challenge caps what OAuth clients ask for

- Failure mode: the MCP endpoint's bearer check named `hay:read` as its required scope, so its `WWW-Authenticate` header carried `scope="hay:read"`. MCP clients request the scopes in that challenge when there are any, so a real client asked for read access only and never got the write tools. The integration test passed because it called the authorize endpoint itself, with no scope.
- Detection signal: a real client's authorize URL has a narrower `scope=` than the metadata's `scopes_supported`; write tools missing from `tools/list` after a normal sign-in.
- Prevention rule: put a scope in the challenge only when it is everything a client should request. Test OAuth servers with a real client library (the SDK's `StreamableHTTPClientTransport` with an `authProvider`), not only with hand-built requests.

## Unbounded repetition in a tokenizer run on tenant text

- Failure mode: the playbook markdown converter matched `<<action:[^>\s]+>>` on text sent by an MCP client. A line of unclosed `<<action:` made every match attempt scan to the end of the line: 1.5 s for 90 KB on the request thread.
- Detection signal: a "stays fast on hostile input" test with repeated unclosed tokens.
- Prevention rule: bound every repetition in a pattern applied to tenant text (`{1,300}`), and keep a timing test with the worst input next to it.


## `useRoute()` above `<NuxtPage>` goes stale when the page is hidden

- Failure mode: `AuthProvider` wraps `<NuxtPage>` and hid it while signed out on a protected page, deciding "protected" from `useRoute().meta`. Above `<NuxtPage>`, Nuxt updates that route only when the next page renders. After a logout the router reached `/login`, the page stayed hidden, the route never caught up, and the app sat on "Loading..." until a refresh.
- Detection signal: the address bar shows the new page while a wrapper still shows the old state; `router.currentRoute.value.path` differs from `$nuxt._route.path`.
- Prevention rule: a component that decides whether to render `<NuxtPage>` reads `useRouter().currentRoute`, never `useRoute()`.

## Reading config when a module loads

- Failure mode: a service imported `auth.config`, which reads `config.domain.useSSL` as the module loads. Two suites that mock `@server/config/env` with only the keys they use could no longer load the service, and failed in CI before any test ran.
- Detection signal: "Test suite failed to run" with `Cannot read properties of undefined` pointing at a config file, in a suite that does not touch the changed feature.
- Prevention rule: read config inside the function that needs it. After adding an import to a widely used service, run the suites that import that service, not only its own tests.

## Patterns run on text other people write

- Failure mode: several patterns (`\s+(.+?)\s*#*\s*$`, an email check, link and image patterns) took seconds to minutes on a few thousand characters of crafted input, on the request thread. Fixing one pattern in a file left another with the same shape next to it.
- Detection signal: a timing test with a long run of the characters two neighbouring quantifiers both accept (spaces, `#`, `[`, `eyJ`) takes far longer at 4,000 characters than at 1,000.
- Prevention rule: every pattern applied to customer, visitor or tenant text gets a timing test at 100,000 characters, and when one pattern in a file is replaced, time all the others in that file too. Cap the input length before parsing where the format allows it.

## Limits on values the product generates

- Failure mode: a 64-character limit was put on form field names. Field names are generated from the field's label, so a form with a long question as a label could no longer be saved or submitted.
- Detection signal: the limit is on a value users never type directly; a realistic fixture (a full-sentence label) fails validation.
- Prevention rule: before bounding a field, find where its values come from and size the limit to the longest value the product itself produces; enforce the same limit where it is saved and where it is submitted.

## `@` in a dashboard translation

- Failure mode: a locale string naming the npm package `@hay-chat/server-sdk` broke message compilation in every locale (vue-i18n reads `@` as a linked message).
- Detection signal: `dashboard/tests/locale-messages.test.ts` fails with "Invalid linked format".
- Prevention rule: write a literal `@` in locale files as `{'@'}`, and run the dashboard locale tests after adding strings.
- 
## An index the planner never picks

- Failure mode: trigram indexes were added for the help center search, with expressions matching the query exactly, and the planner still read every article: joined from the help center's side, a primary-key lookup per article plus a "cheap" `ILIKE` filter always costed less than the index (Postgres does not know the filter reads 200 KB of text per row). A global trigram index would also have made a common word cost every tenant's matches.
- Detection signal: `EXPLAIN (ANALYZE)` on a table of realistic size (tens of thousands of rows, some large) shows the same plan and timing before and after the index. On a test table of a few hundred rows the plan says nothing either way.
- Prevention rule: an index change is done when `EXPLAIN (ANALYZE)` on realistic data shows it used, with timings before and after. For tenant data, lead the index with the tenant column (btree_gin for GIN) and shape the statement so the indexed table is filtered on its own first. A plan test on a small table must rule out the cheaper plans and assert the `Index Cond`, not just the index name: a partial index can be scanned whole without its expression matching.
