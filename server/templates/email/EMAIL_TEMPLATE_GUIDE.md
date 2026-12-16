# Emails

Every email is `base.mjml` (header, white card, footer, styles) with one file from `content/` inside the card. Text lives in `i18n/emails/<language>.json`, or next to the sender for alerts whose text depends on the facts.

See them all: `npx tsx scripts/preview-emails.ts /tmp/hay-emails pt-BR`.

The back office has its own copy of `base.mjml`: change both.

## Rules

- **One fact, one button.** The headline states the news. Show the main fact as an object (a table, a path of dates, the conversation), then one button.
- **Colour says what kind of email it is.** Name the hue at the top: `<!-- hue: apricot -->`. Periwinkle: account and security. Apricot: team and live alerts. Lilac: reports and personal data. Blush: deleting. Plain: a store's own brand, or goodbye. Values: `services/email-hues.ts`.
- **Bale only in friendly emails**, once, beside the headline. Never in security, failed payment or deletion emails.
- **Say why they got it.** The `why` text of a template, or the sender's `footerNote`, goes in the footer.
- **Customer text is data.** Variables are escaped, including `{{ }}`. Translations are not, so they may hold `<strong>` and links.
- **A store's customer sees the store.** Pass `brandName` and its name replaces our logo.

## Blocks

Content files hold column children only (`mj-text`, `mj-table`, `mj-button`), no sections. The classes are in `base.mjml`.

| Need                    | Use                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| Headline and first line | `<h1 class="h">`, `<p class="p">` in one `mj-text`                                                         |
| Bale                    | `<img class="bale" src="{{ assetsUrl }}/bale-mail.png" width="98" alt="" align="right" />` before the `h1` |
| Facts                   | `mj-table` rows with `td.l` (label) and `td.v` (value)                                                     |
| A panel                 | `td.box`                                                                                                   |
| A path of dates         | `td.dot`, `td.when`, `td.what`; states `done`, `now`, `next` (see `notification.mjml`)                     |
| Messages                | `td.them`, `td.us` (see `conversation-waiting.mjml`)                                                       |
| Numbered steps          | `td.step` with `td.digit`, `td.todo`                                                                       |
| Small print             | `<mj-text mj-class="small">`                                                                               |

`{{#if x}}`, `{{else}}` and `{{#each list}}` work, also an `if` inside an `each`. They do not nest otherwise.

Most alerts need no new template: send `notification` with `notificationTitle`, `notificationMessage`, an `actionButton` and any of `quotes`, `details`, `stops`, `relatedItems`, `additionalInfo`, `footerNote`.

## Adding one

1. Add `content/<name>.mjml` with its hue.
2. Add its text to all four files in `i18n/emails/`.
3. Add an example to `tests/helpers/email-samples.ts`. The tests fail until you do, and render it in every language.
4. Format dates with `utils/email-format.ts`, in the reader's language.

## Images and font

Images are in `assets/email/`, served at `/v1/email-assets`. Headlines use Hay Serif only when `EMAIL_HEADLINE_FONT_URL` is set; it is a licensed font, so it is never in this repo. Gmail and Outlook always show Georgia.
