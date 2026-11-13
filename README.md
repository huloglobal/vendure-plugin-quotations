<p align="center"><a href="https://huloglobal.com/vendure-plugins/quotations/"><img src="https://huloglobal.com/vendure-plugins/logos/quotations.svg?v=2" width="96" height="96" alt="HULO Quotations logo"></a></p>

# @huloglobal/vendure-plugin-quotations

End-to-end quotation engine for [Vendure](https://www.vendure.io/):

- **Build** quotes from your catalogue (live prices, per-line + quote-level
  discounts, VAT, validity) or free-text lines — multi-channel, branded.
- **Send** a branded email with a signed customer link.
- **Track** viewed / accepted / declined — acceptance captures a typed-name
  signature; every step lands in a per-quote audit trail.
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

Works on MySQL, MariaDB and PostgreSQL. Admin UI included (Quotes,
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
    message: 'Renewing in November — PO required.',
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
Settings. Requests are throttled (10 an hour per client) and a hidden
`website` field discards bots.

## Admin UI

**Sales → Quotations** (requires the `ReadSettings` permission; writes need
`UpdateSettings`). The page has three tabs — Quotes (inbox, KPIs, detail
and activity trail), the step-by-step editor, and Settings — plus a
**Help** button in the header that opens a three-step drawer (New quote →
Send → Convert).

**Dashboard → Add widget → Quotations** adds a card with the last 7 days'
quotes sent, accepted and value won, the licence notice when one applies,
and a link into the page.

## Weekly report, setup checklist and dashboard widget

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

Unlicensed installs run in the free tier; the 14-day free trial (card required) is started from the admin banner. Afterwards the
plugin drops to the free tier: drafting, pricing and previews stay free —
**sending, chasers and order conversion require a licence** from
https://huloglobal.com/vendure-plugins/quotations/.

## Buying a licence

Pick monthly or annual on the plugin's admin banner and click **Start 14-day free trial** (card required, nothing charged until day 15, cancel any time), or choose lifetime — checkout opens in a new tab and the key installs itself within a minute. You can also buy at https://elite.charity/licence/buy/vendure-plugin-quotations and paste the emailed key into the admin.
