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
  total (a pricing surcharge reconciles quoted vs catalogue pricing).

Works on MySQL, MariaDB and PostgreSQL. Admin UI included (Quotes,
editor with catalogue search, Settings). Licence activation in the admin,
one-click in-app updates.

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

## Licensing

Unlicensed installs run in the free tier; the 14-day free trial (card required) is started from the admin banner. Afterwards the
plugin drops to the free tier: drafting, pricing and previews stay free —
**sending, chasers and order conversion require a licence** from
https://huloglobal.com/vendure-plugins/quotations/.

## Buying a licence

Pick monthly or annual on the plugin's admin banner and click **Start 14-day free trial** (card required, nothing charged until day 15, cancel any time), or choose lifetime — checkout opens in a new tab and the key installs itself within a minute. You can also buy at https://elite.charity/licence/buy/vendure-plugin-quotations and paste the emailed key into the admin.
