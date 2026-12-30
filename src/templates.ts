// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { offerNotice } from './expiry-offer';
import { customerLineCode, partDisplay, PartNumberDisplay } from './part-numbers';
import { formatMoney, isInclusive, totalsRows } from './pricing';
import { quoteVersion } from './quote-version';
import { PO_NUMBER_MAX, referenceRows, VAT_NUMBER_MAX } from './references';
import { QuoteChannelConfig } from './types';

function esc(s: any): string {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A #rgb / #rrggbb colour, else the default: the accent lands inside the page's <style> block. */
export function pageAccent(c: unknown): string {
    const v = String(c ?? '').trim();
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v) ? v : '#1d4ed8';
}

/** The store's website for an href: http(s) as typed, a bare domain gets https://, any other scheme (javascript:, data:) is dropped. */
export function websiteHref(u: unknown): string {
    const v = String(u ?? '').trim();
    if (!v || /[\s"'<>]/.test(v)) return '';
    if (/^https?:\/\//i.test(v)) return v;
    if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('/')) return '';
    return `https://${v}`;
}

function fmtDate(d: any): string {
    if (!d) return '';
    const dt = new Date(d);
    return dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** The public customer-facing quote page (view / accept / decline / print). */
export interface QuotePageExtras {
    /** HULO Payments (or host) pay link for what is due now */
    payUrl?: string;
    /** what the pay button pays, e.g. "Pay the deposit of £500.00" */
    payLabel?: string;
    paid?: boolean;
    /** "A deposit of £500.00 (25%) is due on acceptance; the balance of £1,500.00 follows." */
    depositText?: string;
    pdfUrl?: string;
}

/**
 * `codes` decides the code under each line: the part number with its label,
 * else the SKU unless `hideSku` (see part-numbers.ts). Default: part numbers
 * labelled "Part no.", the SKU otherwise.
 */
export function renderQuotePage(q: any, cfg: QuoteChannelConfig, opts: { message?: string; done?: boolean; preview?: boolean; extra?: QuotePageExtras; codes?: PartNumberDisplay } = {}): string {
    const accent = pageAccent(cfg.accentColor);
    const codes = opts.codes || partDisplay();
    const extra = opts.extra || {};
    const safeUrl = (u?: string) => (u && /^https?:\/\/[^\s"'<>]+$/i.test(u) ? u : '');
    const logoUrl = safeUrl(cfg.logoUrl);
    const website = websiteHref(cfg.websiteUrl);
    const money = (p: number) => formatMoney(p, q.currency);
    const open = ['sent', 'viewed'].includes(q.status);
    const expired = q.status === 'expired' || (q.validUntil && new Date(q.validUntil) < new Date() && open);
    const statusBanner =
        q.status === 'accepted' || q.status === 'converted'
            ? `<div class="banner ok">Accepted${q.acceptedBy ? ` by ${esc(q.acceptedBy)}` : ''}${q.respondedAt ? ` on ${esc(fmtDate(q.respondedAt))}` : ''}. We're on it — you'll hear from us shortly.</div>`
            : q.status === 'declined'
                ? `<div class="banner warn">This quotation was declined${q.respondedAt ? ` on ${esc(fmtDate(q.respondedAt))}` : ''}. Changed your mind? Just reply to the email and we'll refresh it.</div>`
                : expired
                    ? `<div class="banner warn">This quotation expired on ${esc(fmtDate(q.validUntil))}. Contact us and we'll issue an updated one.</div>`
                    : q.status === 'cancelled'
                        ? `<div class="banner warn">This quotation has been withdrawn. Contact us for an updated version.</div>`
                        : '';
    // The last-chance price, while it is on offer (applied, the quote open and not past its date).
    const offer = expired ? null : offerNotice(q);
    const offerBanner = offer
        ? `<div class="banner info offer">Last-chance price: <strong>${esc(money(offer.nowPence))}</strong> (was ${esc(money(offer.wasPence))}) if you accept by ${esc(fmtDate(offer.until))}.</div>`
        : '';

    const rows = (q.lines || []).map((l: any) => {
        const code = customerLineCode(l, codes);
        return `
        <tr>
          <td>${esc(l.description)}${code ? `<div class="sku">${esc(code)}</div>` : ''}</td>
          <td class="num">${l.quantity}</td>
          <td class="num">${money(l.unitPricePence)}</td>
          <td class="num">${Number(l.lineDiscountPercent) > 0 ? esc(Number(l.lineDiscountPercent).toFixed(1).replace(/\.0$/, '')) + '%' : '—'}</td>
          <td class="num">${money(l.totalPence)}</td>
        </tr>`;
    }).join('');

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Quotation ${esc(q.reference)}${cfg.businessName ? ' — ' + esc(cfg.businessName) : ''}</title>
<style>
  :root { color-scheme: light; }
  body { margin:0; background:#f4f6fb; font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; color:#1f2937; }
  .page { max-width:820px; margin:32px auto; padding:0 16px; }
  .card { background:#fff; border:1px solid #e5e7eb; border-radius:14px; overflow:hidden; box-shadow:0 1px 4px rgba(15,20,25,.05); }
  .head { background:${esc(accent)}; color:#fff; padding:22px 30px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; }
  .head img { max-height:40px; }
  .head .biz { font-size:19px; font-weight:700; }
  .head .ref { font-family:ui-monospace,Menlo,monospace; font-size:15px; opacity:.9; }
  .body { padding:26px 30px; }
  .meta { display:flex; flex-wrap:wrap; gap:24px 48px; margin:0 0 22px; }
  .meta div { font-size:13px; color:#6b7280; }
  .meta strong { display:block; font-size:15px; color:#111827; margin-top:2px; }
  table.lines { width:100%; border-collapse:collapse; margin:6px 0 0; }
  table.lines th { text-align:left; font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:#6b7280; padding:8px 10px; border-bottom:2px solid #e5e7eb; }
  table.lines td { padding:11px 10px; border-bottom:1px solid #f1f5f9; vertical-align:top; }
  table.lines .num { text-align:right; white-space:nowrap; }
  .sku { font-size:11px; color:#9ca3af; font-family:ui-monospace,Menlo,monospace; }
  .totals { margin:14px 0 0; margin-left:auto; width:280px; }
  .totals div { display:flex; justify-content:space-between; padding:5px 10px; font-size:14px; }
  .totals .grand { border-top:2px solid #e5e7eb; margin-top:6px; padding-top:10px; font-size:17px; font-weight:700; }
  .notes, .terms { margin:24px 0 0; font-size:13px; color:#4b5563; }
  .notes h3, .terms h3 { font-size:12px; text-transform:uppercase; letter-spacing:.05em; color:#9ca3af; margin:0 0 6px; }
  .banner { margin:0 0 20px; padding:12px 16px; border-radius:10px; font-size:14px; }
  .banner.ok { background:#ecfdf5; border:1px solid #6ee7b7; color:#047857; }
  .banner.warn { background:#fffbeb; border:1px solid #fde68a; color:#92400e; }
  .banner.info { background:#eff6ff; border:1px solid #bfdbfe; color:#1e40af; }
  .paybox { margin:0 0 20px; padding:14px 18px; border-radius:10px; background:#f0fdf4; border:1px solid #86efac; display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; font-weight:600; }
  .paybtn { background:#059669; color:#fff; text-decoration:none; padding:10px 20px; border-radius:8px; font-weight:700; }
  .toolbar { gap:8px; }
  .toolbar .tbtn { background:#fff; border:1px solid #d1d5db; border-radius:8px; padding:8px 16px; font-size:13px; color:inherit; text-decoration:none; }
  .respond { margin:26px 0 0; padding:20px; background:#f8fafc; border:1px solid #e5e7eb; border-radius:12px; }
  .respond h3 { margin:0 0 10px; font-size:16px; }
  .respond input[type=text], .respond textarea { width:100%; box-sizing:border-box; padding:11px 12px; font-size:15px; border:1px solid #d1d5db; border-radius:8px; margin:0 0 10px; font-family:inherit; }
  .respond button { padding:12px 22px; font-size:15px; font-weight:700; border:0; border-radius:8px; cursor:pointer; }
  .respond .accept { background:#059669; color:#fff; }
  .respond .decline { background:#fff; color:#b91c1c; border:1.5px solid #fca5a5; margin-left:10px; }
  .respond .sig-note { font-size:12px; color:#6b7280; margin:4px 0 12px; }
  .respond .refs { display:grid; grid-template-columns:1fr 1fr; gap:0 12px; }
  @media (max-width:560px) { .respond .refs { grid-template-columns:1fr; } }
  .toolbar { display:flex; justify-content:flex-end; margin:0 0 12px; }
  .toolbar button { background:#fff; border:1px solid #d1d5db; border-radius:8px; padding:8px 16px; cursor:pointer; font-size:13px; }
  @media print {
    body { background:#fff; }
    .toolbar, .respond, .banner, .paybox { display:none !important; }
    .card { border:0; box-shadow:none; }
  }
</style>
</head>
<body>
<div class="page">
  <div class="toolbar">${extra.pdfUrl && !opts.preview ? `<a class="tbtn" href="${esc(extra.pdfUrl)}">Download PDF</a>` : ''}<button onclick="window.print()">Print</button></div>
  ${opts.preview ? `<div class="banner info">Staff preview: this is the page the customer sees. Opening it here does not count as the customer opening it, and the accept form is switched off.</div>` : ''}
  ${opts.message ? `<div class="banner ${opts.done ? 'ok' : 'warn'}">${esc(opts.message)}</div>` : ''}
  ${statusBanner}
  ${offerBanner}
  ${extra.paid ? `<div class="banner ok">Paid in full — thank you.</div>`
        : safeUrl(extra.payUrl) && (q.status === 'accepted' || q.status === 'converted') ? `<div class="paybox"><div>${esc(extra.payLabel || 'Pay securely online')}</div><a class="paybtn" href="${esc(safeUrl(extra.payUrl))}" rel="noopener">${esc(extra.payLabel ? 'Pay now' : 'Pay now')} →</a></div>` : ''}
  <div class="card">
    <div class="head">
      ${logoUrl ? `<img src="${esc(logoUrl)}" alt="${esc(cfg.businessName)}">` : `<span class="biz">${esc(cfg.businessName || 'Quotation')}</span>`}
      <span class="ref">Quotation ${esc(q.reference)}</span>
    </div>
    <div class="body">
      <div class="meta">
        <div>Prepared for<strong>${esc(q.customerName)}${q.customerCompany ? ' · ' + esc(q.customerCompany) : ''}</strong></div>
        ${referenceRows(q, 'customer').map(r => `<div>${esc(r.label)}<strong>${esc(r.value)}</strong></div>`).join('\n        ')}
        <div>Date<strong>${esc(fmtDate(q.createdAt))}</strong></div>
        <div>Valid until<strong>${esc(fmtDate(q.validUntil))}</strong></div>
        <div>Total inc. VAT<strong>${esc(money(q.totalPence))}</strong></div>
        ${q.preparedByName ? `<div>Prepared by<strong>${esc(q.preparedByName)}</strong></div>` : ''}
      </div>
      <table class="lines">
        <thead><tr><th>Item</th><th style="text-align:right">Qty</th><th style="text-align:right">${isInclusive(q) ? 'Unit inc. VAT' : 'Unit'}</th><th style="text-align:right">Disc.</th><th style="text-align:right">Total</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="totals">
        ${totalsRows(q).map(r => `<div${r.grand ? ' class="grand"' : ''}${r.muted ? ' style="color:#6b7280;font-size:13px"' : ''}><span>${esc(r.label)}</span><span>${r.negative ? '−' : ''}${esc(money(r.pence))}</span></div>`).join('\n        ')}
      </div>
      ${extra.depositText ? `<div class="notes"><strong>${esc(extra.depositText)}</strong></div>` : ''}
      ${q.notes ? `<div class="notes"><h3>Notes</h3><div>${esc(q.notes).replace(/\n/g, '<br>')}</div></div>` : ''}
      ${q.terms ? `<div class="terms"><h3>Terms</h3><div>${esc(q.terms).replace(/\n/g, '<br>')}</div></div>` : ''}
      ${open && !expired && opts.preview ? `<div class="respond"><h3>Ready to go ahead?</h3><p class="sig-note">The customer types their name here and clicks Accept or Decline. Switched off in the staff preview.</p></div>` : ''}
      ${open && !expired && !opts.preview ? `
      <div class="respond">
        <h3>Ready to go ahead?</h3>
        <form method="post" action="">
          <input type="hidden" name="action" value="accept" id="action-field">
          <input type="hidden" name="v" value="${esc(quoteVersion(q))}">
          <label for="sig">Your full name</label>
          <input type="text" id="sig" name="name" placeholder="Type your full name" autocomplete="name">
          <p class="sig-note">Typing your name and clicking Accept acts as your signature on this quotation.</p>
          <div class="refs">
            <div><label for="po">Purchase order number (optional)</label>
              <input type="text" id="po" name="poNumber" maxlength="${PO_NUMBER_MAX}" autocomplete="off" value="${esc(q.poNumber || '')}"></div>
            <div><label for="vatno">VAT number (optional)</label>
              <input type="text" id="vatno" name="vatNumber" maxlength="${VAT_NUMBER_MAX}" autocomplete="off" value="${esc(q.customerVatNumber || '')}"></div>
          </div>
          <label for="cmt">Comment (optional)</label>
          <textarea id="cmt" name="comment" rows="2" placeholder="Anything we should know?"></textarea>
          <button type="submit" class="accept" onclick="document.getElementById('action-field').value='accept'">Accept quotation</button>
          <button type="submit" class="decline" onclick="document.getElementById('action-field').value='decline';return confirm('Decline this quotation?')">Decline</button>
        </form>
      </div>` : ''}
    </div>
  </div>
  <p style="text-align:center;font-size:12px;color:#9ca3af;margin:18px 0">
    Questions? Just reply to the email this quotation arrived in.
    ${cfg.businessName ? `<br>${esc(cfg.businessName)}${cfg.addressText ? ' · ' + esc(cfg.addressText).replace(/\n/g, ', ') : ''}` : ''}
    ${cfg.phone || cfg.websiteUrl ? `<br>${[cfg.phone ? esc(cfg.phone) : '', website ? `<a href="${esc(website)}" style="color:#9ca3af">${esc(String(cfg.websiteUrl).trim().replace(/^https?:\/\//, ''))}</a>` : ''].filter(Boolean).join(' · ')}` : ''}
  </p>
</div>
</body>
</html>`;
}
