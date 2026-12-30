<p align="center"><a href="https://huloglobal.com/vendure-plugins/quotations/"><img src="https://huloglobal.com/vendure-plugins/logos/quotations.svg?v=2" width="96" height="96" alt="HULO Quotations logo"></a></p>

# @huloglobal/vendure-plugin-quotations

End-to-end quotation engine for [Vendure](https://www.vendure.io/):

- **Build** quotes from your catalogue (live prices, per-line + quote-level
  discounts, VAT, validity) or free-text lines — multi-channel, branded.
- **Send** a branded email with a signed customer link.
- **Track** viewed / accepted / declined — acceptance captures a typed-name
  signature and, optionally, the customer's purchase-order and VAT numbers;
  every step lands in a per-quote audit trail.
- **Chase** automatically: one reminder for unopened quotes and an
  expires-soon nudge, plus auto-expiry.
- **Convert** accepted quotes to Vendure draft orders at the exact quoted
  total and VAT (a pricing surcharge reconciles quoted vs catalogue pricing),
  in the quote's own channel and currency. The price holds through checkout:
  Vendure 3.8+ recalculates draft orders when they leave Draft, and the plugin
  re-balances the surcharge so a later catalogue price or promotion change
  does not move the quoted total (unless an admin has changed the lines).
- **Receive requests** from your storefront: customers ask for a quote from
  a basket, product page or form, and it lands in your inbox pre-priced.
- **Get paid:** a HULO Payments pay link on acceptance (optional deposit,
  then the balance); the quote is marked paid when the order is.
- **PDF** of every quote, a staff preview of the customer page, "My quotes"
  for signed-in customers, a 12-month report and EventBus events.
- **Premium:** templates, follow-up sequences, discount approval, a
  last-chance price before expiry, webhooks (JSON, Slack, Teams), sales
  reports with CSV, deposits, the weekly report and the set-up checklist.

Works on MySQL 8, MariaDB and PostgreSQL. Admin UI included (Quotes,
editor with catalogue search, Settings, a Help drawer and a set-up
checklist), a dashboard widget, and a weekly report by email. Licence
activation in the admin, one-click in-app updates.

Catalogue search in the editor reads Vendure's search index once the
channel has been indexed (the default search plugin's `search_index_item`
table) and falls back to the live product tables when it is empty or absent,
so it works with or without the default search plugin.

## Install

```bash
yarn add @huloglobal/vendure-plugin-quotations
```

```ts
// vendure-config.ts
import { QuotationsPlugin } from '@huloglobal/vendure-plugin-quotations';

plugins: [
  QuotationsPlugin.init({
    publicBaseUrl: 'https://shop.example.com',
    licenceKey: process.env.HULO_LICENCE_KEY_QUOTATIONS, // optional — or activate in the admin
  }),
  AdminUiPlugin.init({
    app: compileUiExtensions({ extensions: [QuotationsPlugin.uiExtensions /* … */] }),
  }),
]
```

SMTP comes from `SMTP_SERVER` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD`
/ `SMTP_FROM` (or pass `smtp` in `init()`).

## Let customers request a quote

Post JSON from your storefront (server-side or from the browser — the
endpoint is public and CORS follows your Vendure `apiOptions.cors`). Send
the channel's token so the request lands on the right channel:

```ts
await fetch('https://shop.example.com/quotations/request', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'vendure-token': CHANNEL_TOKEN },
  body: JSON.stringify({
    name: 'Jane Buyer',
    email: 'jane@example.co.uk',
    company: 'Example Ltd',          // optional
    phone: '+44 20 7946 0000',       // optional
    poNumber: 'PO-4471',             // optional, the customer's purchase-order number
    vatNumber: 'GB 123 4567 89',     // optional
    message: 'Renewing in November.',
    source: 'basket',                // free text: basket, product:<slug>, calculator…
    lines: [                         // optional; catalogue lines are priced at list
      { productVariantId: 42, quantity: 25 },
      { sku: 'WS25-STD-16C', quantity: 2 },
      { description: 'Installation day on site', quantity: 1 },
    ],
  }),
});
// → { ok: true, reference: 'Q-2026-0012', message: 'Thanks — …' }
```

The quote appears under **Sales → Quotations** as *requested*; price any
free-text lines, then **Send to customer**. Turn requests off per channel in
Settings. Requests are throttled (10 an hour per client and 10 an hour per e-mail
address, the latter counted in the database) and a hidden `website` field
discards bots. A request posted with the customer's shop session (cookie or
bearer token) is linked to their account and shows under "My quotes"; guest
requests are never linked by e-mail address.

**Prices and VAT.** Catalogue lines are priced the way the channel prices
them. On a channel with *prices include tax* the variant price already
carries VAT, so the quote is VAT-inclusive: its total is the basket total and
the VAT inside it is shown separately ("Includes VAT (20%)"). Otherwise VAT is
added on top. The rate is the variant's own (its tax category in the channel's
default tax zone). New admin quotes follow the channel too, and the editor's
Pricing step has a **Line prices include VAT** switch.

### Posting from your storefront's server

If your storefront relays the request from its own server, every visitor
reaches the API from that server's address and shares one per-IP budget. Pass
the visitor's address in `x-real-client-ip` with a shared secret, and tell the
plugin to trust it (off by default; the header is ignored without the secret):

```ts
QuotationsPlugin.init({
  // …
  trustedClientIp: {
    secret: process.env.QUOTATIONS_PROXY_SECRET, // sent by the relay in `x-quotations-proxy`
    // secretHeader: 'x-checkout-guard-proxy',   // reuse HULO Checkout Guard's header and secret
    // trustedProxies: ['127.0.0.1', '::1'],     // optional: only from these socket peers
  },
}),
```

```ts
// In the storefront's server code:
headers: {
  'content-type': 'application/json', 'vendure-token': CHANNEL_TOKEN,
  'x-real-client-ip': visitorIp, 'x-quotations-proxy': process.env.QUOTATIONS_PROXY_SECRET,
}
```

The address the request was counted against is kept on the quote
(`requestIp`) for the admin.

## Customer PO and VAT numbers

Every quote can carry the customer's purchase-order number and VAT number,
both optional. Staff set them in the editor or, in any state (an accepted quote
included), from the quote's detail panel; the customer can type them on the
accept form of the quote page (an empty field keeps what the quote already has;
a decline never changes them); a storefront request can send them as
`poNumber` and `vatNumber`. They are shown on the quote page, its PDF and the
customer e-mails, searched in the Quotes list (by PO number), added to the
sales CSV, the webhook payload (`po_number`, `customer.vat_number`) and the
EventBus quote, and are available to e-mail templates as `{{poNumber}}` and
`{{vatNumber}}`.

Input is cleaned on the way in: line breaks, control characters, tags and
invisible characters are removed; PO numbers are capped at 64 characters and
VAT numbers keep only letters, digits, spaces and hyphens (32 characters,
upper case). Everything is HTML-escaped wherever it is shown. They are the
customer's own references, so changing them does not invalidate an acceptance,
an approval or a sent link, and nothing is e-mailed when staff change them.

**On conversion** they go into the host's own fields when its Vendure config
has them: an `Order` custom field `poNumber` (string) and an `Address` custom
field `vat` (string) on the draft order's billing address. Either way the draft
order gets a private note with both, and they stay on the quote.

## Manufacturer part numbers instead of SKUs

If your SKUs are your own stock or supplier codes, customers can see the
manufacturer's part number instead. Keep the part number in a ProductVariant
custom field and point the plugin at it:

```ts
QuotationsPlugin.init({
  // …
  partNumbers: {
    customField: 'mpn',                // a string, text or localeString ProductVariant custom field
    pattern: '^[A-Z0-9]{2,4}-\\d{5}$', // optional: only values matching this are used
    label: 'Part no.',                 // optional, the default
    hideSku: true,                     // optional: never show the SKU to customers
  },
}),
```

- Each quote line keeps its SKU and gets its own **part number**. A catalogue
  line takes the variant's value when it is created or priced (in the editor, a
  catalogue pick, a storefront request, a revision or duplicate, a template), if
  it is set and matches `pattern`. It is a snapshot: changing the catalogue
  later does not change quotes already made.
- In the editor each line has a **Part no.** field. A part number typed there is
  kept as typed (trimmed, tags and control characters removed, 64 characters at
  most) and is never replaced from the catalogue; clear it to take the
  catalogue's again. The catalogue search shows the part number next to the SKU.
- **Customers** (quote page, PDF, e-mails, request acknowledgement, "My quotes")
  see `Part no. EP2-25205`. A line without a part number shows its SKU as before,
  or, with `hideSku: true`, no code at all.
- **Staff** (admin, store notifications) see both. The sales CSV has a
  "Part number" column at the end, and webhooks (`lines[].part_number`) and
  EventBus quotes (`lines[].partNumber`) carry both codes.
- Converting a quote to an order uses the line's variant, as before; SKUs are
  never changed.
- The option is checked at start-up: if the custom field is not a single,
  unencrypted text field on ProductVariant, or `pattern` is not a valid regular
  expression, a warning is logged once and part numbers are not taken from the
  catalogue; the label, `hideSku` and part numbers typed in the editor still
  apply. Free, no licence needed.

The column `quotation_line.partNumber` (VARCHAR 64, nullable) is added on
start-up. Quotes without part numbers keep their acceptance fingerprint, so
links already sent stay valid.

## "My quotes" for signed-in customers

```ts
const res = await fetch('https://shop.example.com/quotations/my', {
  headers: { authorization: `Bearer ${shopToken}`, 'vendure-token': CHANNEL_TOKEN },
});
// → { items: [{ reference, status, statusLabel, date, validUntil, totalPence, currency,
//              url, pdfUrl, payUrl, paid, canRespond, poNumber,
//              lines: [{ description, quantity, partNumber, code }] }] }   (401 when not signed in)
```

Only quotes linked to the customer's account are listed (staff link them with
the customer picker); drafts are never shown. `lines` is empty for a request
still awaiting a price; `code` is what to show under a line (the part number
with its label, else the SKU unless `hideSku`, else '').

## E-mails

Every message the plugin sends shares one design: a 600px white card, your
logo (or business name) over a 3px bar in your accent colour, a heading, the
quote's reference, validity and total in a summary box, a button, a "Kind
regards" sign-off with your reply-to address, and a footer strip with your
address, phone, website and footer note. Inline styles only, with a
plain-text part. It is set from **Settings** (business name, logo URL, accent
colour, reply-to, address, phone, website, footer note); nothing extra.

- **To customers:** the quote, test sends (marked "Test send"), the chaser,
  the expiry reminder, the last-chance price (premium), follow-up steps,
  pay-link e-mails (whole amount, deposit or balance) and the request
  acknowledgement. Your subject and body templates are used as written; the
  summary box and button go where the body has `{{quoteUrl}}` on a line of
  its own, else before your sign-off.
- **To your team (compact):** new request, first view, accepted, declined,
  approval requested, approved or not.
- **Weekly report:** the licence SDK's report layout with your logo and
  accent colour.

## PDF

`GET /quotations/quote/:token/pdf` (the customer link, rate-limited, never
cached, does not count as opening the quote) and `GET /quotations/quotes/:id/pdf`
(admin). Built in, no dependency: A4, Helvetica, Western European text
(other scripts print as "?"; the customer page shows every language). Turn on
**Settings → Attach the quote as a PDF** to attach it to the quote e-mail.

## Pay links and deposits

With HULO Payments for Vendure installed (or your own provider passed as
`payLinks` in `init()`), an accepted quote can be paid online: the quote
becomes a draft order at the quoted total, the order moves to
ArrangingPayment (a free shipping method is chosen when the channel has one;
otherwise the admin is told what is missing), and the customer gets a pay
link. Turn on **Settings → Pay link on acceptance** to do this the moment the
customer accepts, or use **Create pay link** on the quote. The quote is marked
paid when the order's settled payments cover the quoted total. Quotations
works the same with or without HULO Payments.

```ts
QuotationsPlugin.init({
  payLinks: { create: async (ctx, { orderCode, amount, currency, description, reference }) => ({ url, ref }) },
});
```

**Deposits (premium):** set a percentage (and optionally a per-currency
threshold, e.g. `GBP 1000, EUR 1200`) or a per-quote override. The customer
pays the deposit link first, then the balance link, both on the same order;
deposit + balance equal the quoted total exactly.

## Last-chance price before expiry (premium)

Turn on **Settings → Follow-ups → Last-chance price** to take a percentage
off a sent quote's price some days before it expires and e-mail the customer
once. Accepting converts at the reduced price. Off by default, set per
channel.

- **Settings:** the percentage (0.5–50%, default 5%) and how many days
  before the quote's valid-until date (1–30, default 3). They are the
  channel settings `expiryOfferEnabled`, `expiryOfferPercent` and
  `expiryOfferDays` (`GET` / `POST /quotations/config`); values outside the
  bounds are brought inside them.
- **Which quotes:** the hourly job (after auto-expiry, before the chaser and
  expiry reminders) takes open quotes (sent or viewed) that are not
  converted, cost more than nothing, have never been considered for an
  offer, are valid for longer than the window (a quote valid for 3 days is
  not discounted the moment it arrives) and now expire within it. At most 25
  a channel an hour.
- **The price:** the percentage comes off what the customer would pay, in
  the quote's own price basis (ex-VAT, or VAT-inclusive). A quote without a
  discount gets a percentage discount; a percentage discount d becomes
  100 − (100 − d)(100 − p)/100 (two decimals, so 10% then 5% is 14.5%); a
  fixed discount grows by p% of what is left after it. VAT is worked out as
  for any quote. Lines, status and validity never change.
- **The e-mail:** "Your quotation Q-2026-0123: 5% off if you accept by
  3 January 2027": the quote expires on that date and, accepted by then,
  costs £114.00 instead of £120.00. The shared design with a "Was" row and
  the **Review and accept your quotation** button, and the PDF when the
  channel attaches it. It counts as the expiry reminder, so the customer gets
  one e-mail about the date. If it cannot be sent, the price goes back and
  the next hour tries again. Without SMTP no offers are made.
- **The customer page and PDF** say "Last-chance price: £114.00 (was
  £120.00) if you accept by 3 January 2027" while the offer stands.
- **Accepting:** the customer accepts the stored, reduced total and the
  draft order comes to exactly that total. Someone who opened the page before
  the offer and accepts afterwards is not recorded as accepting the earlier
  price: the page shows the new one ("The price of this quotation has come
  down since you opened it…") and they accept again.
- **Discount approval:** when an approval limit is set and the reduced price
  would be over it, no offer is made; the quote keeps its price and its
  activity says why.
- **Once per quote:** an edit keeps the price as staff set it (the "was"
  price is no longer shown) and never brings a second offer; a revision or
  copy carries the reduced price and the offer, so offers never stack.
  Extending the validity keeps the reduced price, and the notice shows the
  new date.
- **Activity and webhooks:** `expiry_offer` ("Last-chance price: 5% off,
  £120.00 → £114.00, e-mailed to …"), `expiry_offer_skip` (with why) and
  `expiry_offer_fail` in the quote's activity; the webhook event
  `quote_expiry_offer` ("Last-chance price offered") for each offer that
  went out. The detail panel shows when it was applied, the percentage and
  the earlier total.

## EventBus events

```ts
import { QuotationEvent } from '@huloglobal/vendure-plugin-quotations';
eventBus.ofType(QuotationEvent).pipe(filter(e => e.type === 'accepted')).subscribe(e => { /* e.quote, e.detail, e.actor */ });
```

Types: `created`, `requested`, `updated`, `sent`, `viewed`, `accepted`,
`declined`, `expired`, `cancelled`, `converted`, `paid`, `payment`,
`approval`, `followup`, `deleted`.

## Premium features

- **Templates** (Templates tab): save a quote's lines, discounts, VAT, notes,
  terms, validity and currency; start new drafts from them.
- **Follow-up sequences** (Settings): up to three e-mails N days after
  sending, while the quote is open and unpaid.
- **Discount approval** (Settings): a quote whose discount off list (percent
  or amount) or total is over a limit cannot be sent or marked as sent until
  an approver approves that exact version; any edit needs a new approval.
- **Last-chance price** (Settings → Follow-ups): a percentage off a sent
  quote some days before it expires, e-mailed once; see
  [Last-chance price before expiry](#last-chance-price-before-expiry-premium).
- **Webhooks** (Settings, up to five): JSON (signed
  `X-Hulo-Signature: sha256=HMAC-SHA256(secret, "<X-Hulo-Timestamp>.<body>")`),
  Slack or Microsoft Teams. Events: request created, quote sent, opened,
  accepted, declined, paid, expired, converted, approval requested,
  last-chance price offered. Public
  addresses only, retries with back-off, a 30-day delivery log.
- **Sales reports** (Reports tab) by member of staff and by source, per
  currency, with a CSV export.
- **Deposits**, the **weekly report** and the **set-up checklist**.

## Admin UI

**Sales → Quotations** (requires the `ReadSettings` permission; writes need
`UpdateSettings`). The page has five tabs — Quotes (inbox, KPIs per
currency, detail with payment, deposit and approval, activity trail), the
step-by-step editor, Reports (12 months; sales by staff and source),
Templates, and Settings — plus a
**Help** button in the header that opens a three-step drawer (New quote →
Send → Convert).

**Dashboard → Add widget → Quotations** adds a card with the last 7 days'
quotes sent, accepted and value won, the licence notice when one applies,
and a link into the page.

## Weekly report, setup checklist and dashboard widget

The weekly report and the set-up checklist are **premium** (licence or the
14-day evaluation). Without premium the report is not sent and the checklist
is not shown; their settings are kept and they resume when a licence is active.

**Set-up checklist.** The top of the Quotes tab shows what is left to do,
each item checked against the real state: an email server reachable
(`SMTP_*` env or the `smtp` option), a reply-to or notify address saved
for a channel, your business name or logo saved, quote requests arriving
from the storefront (or dismissed, if you only quote by hand) and the
first quote sent. **Hide** collapses it; it disappears for good once every
item is done and comes back if one becomes undone.

**Weekly report.** Every **Monday at 08:00** (server-local time) the
plugin emails one short report for the week just gone: quotes created,
sent and accepted, value won from accepted quotes, storefront requests
received and the win rate on quotes sent, each against the previous week,
plus up to three next steps taken from the checklist. The numbers are the
same ones the plugin reports anonymously to the licence server (counts
and totals only, never customer data).

- Recipient: **Settings → Weekly report**. Left empty it goes to the first
  channel's notify address, else its reply-to address, else the email on
  your licence, else the address you gave for the trial reminder.
- Turn it off with the switch on the same card; **Send me a test** sends
  the week-to-date report now, **Preview** opens it in a new tab.
- It uses the same SMTP settings as quote emails (`SMTP_SERVER`,
  `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` or `smtp` in
  `init()`); without them nothing is sent and the test button says why.
- Runs on the worker only, once per install however many workers you run;
  `disableCron: true` also disables it.

Endpoints (admin session): `GET /quotations/setup`,
`POST /quotations/setup/dismiss`, `GET|POST /quotations/digest/settings`,
`POST /quotations/digest/send-test`, `GET /quotations/digest/preview`,
`GET /quotations/widget`.

## Licensing

Unlicensed installs run in the free tier, with a 14-day evaluation of the
premium features (no card). **Free:** building, sending, test sends, mark as
sent, the customer page with signature, PDF, storefront requests, "My quotes",
the chaser and expiry reminder, auto-expiry, pay links on acceptance, KPIs,
the 12-month report and EventBus events. **Premium** (licence from
https://huloglobal.com/vendure-plugins/quotations/): converting to a draft
order from the admin, templates, follow-up sequences, discount approval,
the last-chance price before expiry, webhooks, sales reports with CSV,
deposits, the weekly report and the set-up checklist.

## Buying a licence

Pick monthly or annual on the plugin's admin banner and click **Subscribe** (cancel any time), or choose lifetime — checkout opens in a new tab and the key installs itself within a minute. You can also buy at https://elite.charity/licence/buy/vendure-plugin-quotations and paste the emailed key into the admin.

## Licence and source code

This package is free software under the
[GNU Affero General Public License version 3](./LICENSE) (`AGPL-3.0-only`).
You may run, copy, study, modify and redistribute it under that licence,
whether you got it from the [public source](https://github.com/huloglobal/vendure-plugin-quotations) or from npm.

- **Modified versions used over a network:** if you modify this plugin and
  let other people use it over a network (for example shop staff in the
  admin or shoppers on the storefront), section 13 of the AGPL requires you
  to offer those users the complete source code of your modified version.
- **What HULO sells:** licence keys that switch on the licensed features,
  updates and security notices delivered through HULO's services,
  HULO-hosted services and support. These are sold separately from the code
  and buying them does not change your rights under the AGPL. See the
  [Plugin Terms](https://huloglobal.com/legal/terms/) and
  [Open source and licensing](https://huloglobal.com/legal/open-source/).
- **Update and security notices:** the admin's update banner asks the HULO
  licence server (`POST /licence/updates/check`) once a day, sending the plugin
  name, its version and the licence key or evaluation token, and nothing
  about the shop's customers. Installs without a key or active evaluation see
  no update or security notices and the one-click updater is off; installing
  any version with npm or yarn is unaffected.
- **Names and logos:** the AGPL does not licence the "HULO" and
  "HULO Global" names or logos. Please do not use them for a modified
  version.
- **Source for this version:** https://github.com/huloglobal/vendure-plugin-quotations/tree/v0.14.0

