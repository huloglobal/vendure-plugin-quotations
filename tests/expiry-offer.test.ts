// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import * as zlib from 'zlib';

import {
    clampOfferDays, clampOfferPercent, expiryOfferFor, offerDiscount, offerNotice, offerPercentText, preOfferQuote,
    EXPIRY_OFFER_MAX_DAYS, EXPIRY_OFFER_MAX_PCT, EXPIRY_OFFER_MIN_DAYS, EXPIRY_OFFER_MIN_PCT,
} from '../src/expiry-offer';
import { customerQuoteMail } from '../src/emails';
import { renderQuotePdf } from '../src/pdf';
import { quoteTotals } from '../src/pricing';
import { TRAIL_TO_WEBHOOK, WEBHOOK_EVENTS } from '../src/pro-settings';
import { quoteVersion } from '../src/quote-version';
import { renderQuotePage } from '../src/templates';
import { DEFAULT_CONFIG } from '../src/types';

const cfg: any = { ...DEFAULT_CONFIG, channelId: 1, businessName: 'Acme' };
const line = (unitPricePence: number, over: any = {}) => ({ description: 'Service', quantity: 1, unitPricePence, lineDiscountPercent: 0, ...over });
/** A stored quote: totals as quoteTotals worked them out. */
function quote(lines: any[], over: any = {}) {
    const discountType = over.discountType || 'none';
    const discountValue = Number(over.discountValue || 0);
    const vatRate = over.vatRate ?? 20;
    const inc = !!over.pricesIncludeTax;
    const withTotals = lines.map(l => ({ ...l, totalPence: Math.round(l.quantity * l.unitPricePence * (100 - (l.lineDiscountPercent || 0)) / 100) }));
    return {
        id: 5, channelId: 1, reference: 'Q-2026-0123', status: 'sent', currency: 'GBP', token: 't'.repeat(48),
        customerName: 'Ada', customerEmail: 'ada@example.org', validUntil: '2099-01-03T12:00:00Z',
        lines: withTotals, discountType, discountValue, vatRate, pricesIncludeTax: inc ? 1 : 0,
        ...quoteTotals(withTotals as any, discountType, discountValue, vatRate, inc),
        ...over,
    };
}
/** The quote with its offer applied, as the job stores it. */
function offered(q: any, percent = 5) {
    const o = expiryOfferFor(q, percent)!;
    return {
        ...q, ...o.totals, discountType: o.discountType, discountValue: o.discountValue,
        expiryOfferAt: '2098-12-31T12:00:00Z', expiryOfferPercent: o.percent,
        preOfferTotalPence: q.totalPence, preOfferDiscountType: q.discountType, preOfferDiscountValue: q.discountValue,
    };
}
const inflate = (pdf: Buffer) => zlib.inflateSync(Buffer.from(/stream\n([\s\S]*?)\nendstream/.exec(pdf.toString('latin1'))![1], 'latin1')).toString('latin1');

describe('last-chance price: settings bounds', () => {
    it('the percentage is 0.5–50 with two decimals; blanks and junk take the default', () => {
        expect(clampOfferPercent(5)).toBe(5);
        expect(clampOfferPercent('7.5')).toBe(7.5);
        expect(clampOfferPercent('7,5')).toBe(7.5);
        expect(clampOfferPercent(12.345)).toBe(12.35);
        expect(clampOfferPercent(0.1)).toBe(EXPIRY_OFFER_MIN_PCT);
        expect(clampOfferPercent(0)).toBe(EXPIRY_OFFER_MIN_PCT);
        expect(clampOfferPercent(-3)).toBe(EXPIRY_OFFER_MIN_PCT);
        expect(clampOfferPercent(75)).toBe(EXPIRY_OFFER_MAX_PCT);
        expect(clampOfferPercent('')).toBe(5);
        expect(clampOfferPercent(null)).toBe(5);
        expect(clampOfferPercent('abc')).toBe(5);
        expect(clampOfferPercent(undefined, 3)).toBe(3);
        // DECIMAL columns come back as strings on MySQL and PostgreSQL.
        expect(clampOfferPercent('5.00')).toBe(5);
    });
    it('the days are whole, 1–30', () => {
        expect(clampOfferDays(3)).toBe(3);
        expect(clampOfferDays('7')).toBe(7);
        expect(clampOfferDays(2.9)).toBe(2);
        expect(clampOfferDays(0)).toBe(EXPIRY_OFFER_MIN_DAYS);
        expect(clampOfferDays(90)).toBe(EXPIRY_OFFER_MAX_DAYS);
        expect(clampOfferDays('')).toBe(3);
        expect(clampOfferDays('x')).toBe(3);
    });
    it('the percentage reads naturally', () => {
        expect(offerPercentText(5)).toBe('5%');
        expect(offerPercentText('7.50')).toBe('7.5%');
        expect(offerPercentText(19.06)).toBe('19.06%');
    });
});

describe('last-chance price: the new discount', () => {
    it('no discount: the percentage itself', () => {
        expect(offerDiscount({ discountType: 'none', discountValue: 0 }, 10_000, 5)).toEqual({ discountType: 'percent', discountValue: 5 });
        expect(offerDiscount({}, 10_000, 7.5)).toEqual({ discountType: 'percent', discountValue: 7.5 });
    });
    it('a percentage d: 100 − (100 − d)(100 − p)/100, two decimals, half-up', () => {
        expect(offerDiscount({ discountType: 'percent', discountValue: 10 }, 10_000, 5).discountValue).toBe(14.5);
        expect(offerDiscount({ discountType: 'percent', discountValue: 33.33 }, 10_000, 5).discountValue).toBe(36.66);
        // 100 − 87.5 × 92.5 / 100 = 19.0625
        expect(offerDiscount({ discountType: 'percent', discountValue: 12.5 }, 10_000, 7.5).discountValue).toBe(19.06);
        // 100 − 87.55 × 92.5 / 100 = 19.01625 → 19.02
        expect(offerDiscount({ discountType: 'percent', discountValue: 12.45 }, 10_000, 7.5).discountValue).toBe(19.02);
        // Strings from the database, and a full discount stays full.
        expect(offerDiscount({ discountType: 'percent', discountValue: '20.00' }, 10_000, 5).discountValue).toBe(24);
        expect(offerDiscount({ discountType: 'percent', discountValue: 100 }, 10_000, 50).discountValue).toBe(100);
    });
    it('a fixed amount F: F + round((lines − F) × p / 100), never more than the lines', () => {
        expect(offerDiscount({ discountType: 'fixed', discountValue: 1_000 }, 10_000, 5)).toEqual({ discountType: 'fixed', discountValue: 1_450 });
        // 9,001 × 5% = 450.05 → 450
        expect(offerDiscount({ discountType: 'fixed', discountValue: 999 }, 10_000, 5).discountValue).toBe(1_449);
        // 9,010 × 5% = 450.5 → 451 (half-up)
        expect(offerDiscount({ discountType: 'fixed', discountValue: 990 }, 10_000, 5).discountValue).toBe(1_441);
        // A fixed discount over the lines counts as the lines (as quoteTotals clamps it).
        expect(offerDiscount({ discountType: 'fixed', discountValue: 50_000 }, 10_000, 50).discountValue).toBe(10_000);
        expect(offerDiscount({ discountType: 'fixed', discountValue: 9_999 }, 10_000, 50).discountValue).toBeLessThanOrEqual(10_000);
    });
    it('the percentage is held to its bounds here too', () => {
        expect(offerDiscount({}, 10_000, 80).discountValue).toBe(50);
        expect(offerDiscount({}, 10_000, 0.1).discountValue).toBe(0.5);
    });
});

describe('last-chance price: the quote at the reduced price', () => {
    it('ex-VAT, no discount: 5% off £120.00 is £114.00, VAT on the reduced net', () => {
        const q = quote([line(10_000)]);
        expect(q.totalPence).toBe(12_000);
        const o = expiryOfferFor(q, 5)!;
        expect(o.discountType).toBe('percent');
        expect(o.discountValue).toBe(5);
        expect(o.totals).toEqual({ subTotalPence: 10_000, discountPence: 500, vatPence: 1_900, totalPence: 11_400 });
        expect(o.wasPence).toBe(12_000);
        expect(o.savedPence).toBe(600);
        expect(o.percent).toBe(5);
    });
    it('ex-VAT, a percentage already: 5% off what the customer pays, exactly', () => {
        const q = quote([line(10_000)], { discountType: 'percent', discountValue: 10 });
        expect(q.totalPence).toBe(10_800);
        const o = expiryOfferFor(q, 5)!;
        expect(o.discountValue).toBe(14.5);
        expect(o.totals.totalPence).toBe(10_260);
        expect(o.savedPence).toBe(540); // 5% of £108.00
    });
    it('ex-VAT, a fixed amount: stays fixed, in pence', () => {
        const q = quote([line(10_000)], { discountType: 'fixed', discountValue: 1_000 });
        const o = expiryOfferFor(q, 5)!;
        expect(o.discountType).toBe('fixed');
        expect(o.discountValue).toBe(1_450);
        expect(o.totals).toEqual({ subTotalPence: 10_000, discountPence: 1_450, vatPence: 1_710, totalPence: 10_260 });
    });
    it('inc-VAT, no discount: the gross comes down by the percentage, the VAT split out of it', () => {
        const q = quote([line(12_000)], { pricesIncludeTax: true });
        expect(q.totalPence).toBe(12_000);
        const o = expiryOfferFor(q, 5)!;
        expect(o.totals).toEqual({ subTotalPence: 10_000, discountPence: 500, vatPence: 1_900, totalPence: 11_400 });
    });
    it('inc-VAT, a fixed amount: the fixed amount stays gross', () => {
        const q = quote([line(12_000)], { pricesIncludeTax: true, discountType: 'fixed', discountValue: 1_200 });
        expect(q.totalPence).toBe(10_800);
        const o = expiryOfferFor(q, 5)!;
        expect(o.discountValue).toBe(1_740);
        expect(o.totals.totalPence).toBe(10_260);
        expect(o.totals.vatPence).toBe(10_260 - 8_550);
        // The stored meaning holds: subtotal − discount + VAT = total.
        expect(o.totals.subTotalPence - o.totals.discountPence + o.totals.vatPence).toBe(o.totals.totalPence);
    });
    it('odd amounts round to whole pence and the figures always add up', () => {
        for (const price of [1, 3, 99, 333, 9_999, 12_345, 1_000_001]) {
            for (const inc of [false, true]) {
                for (const [type, value] of [['none', 0], ['percent', 12.5], ['fixed', Math.floor(price / 3)]] as const) {
                    for (const p of [0.5, 5, 7.25, 50]) {
                        const q = quote([line(price, { quantity: 3, lineDiscountPercent: 10 })], { pricesIncludeTax: inc, discountType: type, discountValue: value, vatRate: 17.5 });
                        const o = expiryOfferFor(q, p);
                        if (!o) continue;
                        const t = o.totals;
                        for (const v of Object.values(t)) expect(Number.isInteger(v)).toBe(true);
                        expect(t.totalPence).toBeGreaterThan(0);
                        expect(t.totalPence).toBeLessThan(q.totalPence);
                        expect(t.subTotalPence - t.discountPence + t.vatPence).toBe(t.totalPence);
                        // Never far from p% off what the customer pays (whole pence, two-decimal percentages).
                        expect(Math.abs(o.savedPence - q.totalPence * p / 100)).toBeLessThanOrEqual(Math.max(2, q.totalPence * 0.0002));
                    }
                }
            }
        }
    });
    it('nothing to take off: null (empty, free, fully discounted, or it rounds to nothing)', () => {
        expect(expiryOfferFor(quote([]), 5)).toBeNull();
        expect(expiryOfferFor(quote([line(0)]), 5)).toBeNull();
        expect(expiryOfferFor(quote([line(10_000)], { discountType: 'percent', discountValue: 100 }), 5)).toBeNull();
        expect(expiryOfferFor(quote([line(10_000)], { discountType: 'fixed', discountValue: 10_000 }), 5)).toBeNull();
        // 0.5% of 5p rounds to nothing.
        expect(expiryOfferFor(quote([line(5)], { vatRate: 0 }), 0.5)).toBeNull();
        // Never a free quote: the last penny stays.
        expect(expiryOfferFor(quote([line(10_000)], { discountType: 'fixed', discountValue: 9_999, vatRate: 0 }), 50)).toBeNull();
    });
    it('a percentage that is not positive offers nothing; one over the limit is held to 50%', () => {
        const q = quote([line(10_000)]);
        expect(expiryOfferFor(q, 0)).toBeNull();
        expect(expiryOfferFor(q, -5)).toBeNull();
        expect(expiryOfferFor(q, 'x')).toBeNull();
        expect(expiryOfferFor(q, 90)!.percent).toBe(50);
        expect(expiryOfferFor(q, 90)!.totals.totalPence).toBe(6_000);
    });
    it('line values from the database (strings) work the same', () => {
        const q = quote([line(10_000)]);
        const asStrings = { ...q, vatRate: '20.00', discountValue: '0.00', lines: q.lines.map((l: any) => ({ ...l, quantity: '1', unitPricePence: '10000', lineDiscountPercent: '0.00' })) };
        expect(expiryOfferFor(asStrings, '5.00')!.totals.totalPence).toBe(11_400);
    });
});

describe('last-chance price: what the customer is shown', () => {
    const now = new Date('2098-12-31T13:00:00Z');
    it('the notice shows while the offer is applied, the quote open and in date', () => {
        const q = offered(quote([line(10_000)]));
        expect(offerNotice(q, now)).toEqual({ percent: 5, wasPence: 12_000, nowPence: 11_400, until: new Date('2099-01-03T12:00:00Z') });
        expect(offerNotice({ ...q, status: 'viewed' }, now)).not.toBeNull();
        for (const status of ['draft', 'accepted', 'converted', 'declined', 'expired', 'cancelled']) expect(offerNotice({ ...q, status }, now)).toBeNull();
        expect(offerNotice(q, new Date('2099-01-04T00:00:00Z'))).toBeNull();
        // Skipped (no percentage), edited since (no earlier total), or not lower: no notice.
        expect(offerNotice({ ...q, expiryOfferPercent: null }, now)).toBeNull();
        expect(offerNotice({ ...q, preOfferTotalPence: null }, now)).toBeNull();
        expect(offerNotice({ ...q, preOfferTotalPence: 11_400 }, now)).toBeNull();
        expect(offerNotice(quote([line(10_000)]), now)).toBeNull();
    });
    it('the page says the last-chance price, what it was and by when', () => {
        const html = renderQuotePage(offered(quote([line(10_000)])), cfg);
        expect(html).toContain('Last-chance price: <strong>£114.00</strong> (was £120.00) if you accept by 3 January 2099.');
        expect(renderQuotePage(quote([line(10_000)]), cfg)).not.toContain('Last-chance price');
        expect(renderQuotePage({ ...offered(quote([line(10_000)])), status: 'accepted' }, cfg)).not.toContain('Last-chance price');
        expect(renderQuotePage({ ...offered(quote([line(10_000)])), validUntil: '2020-01-01T00:00:00Z' }, cfg)).not.toContain('Last-chance price');
    });
    it('so does the PDF', () => {
        const pdf = inflate(renderQuotePdf(offered(quote([line(10_000)])), cfg, 'https://shop.example.test/q'));
        // £ is written as the octal escape \243 (WinAnsi), parentheses escaped.
        expect(pdf).toContain('(Last-chance price: \\243114.00 \\(was \\243120.00\\) if you accept by 3 January 2099.) Tj');
        expect(inflate(renderQuotePdf(quote([line(10_000)]), cfg))).not.toContain('Last-chance');
    });
    it('the e-mail: reduced total, the earlier one as "Was", the review-and-accept button', () => {
        const q = offered(quote([line(10_000)]));
        const url = 'https://shop.example.test/quotations/quote/tok';
        const body = `Hi Ada,\n\nYour quotation Q-2026-0123 expires on 3 January 2099. If you accept it by then, the price is £114.00 instead of £120.00.\n\n${url}\n\nKind regards,\nAcme`;
        const mail = customerQuoteMail({ q, cfg, kind: 'expiry-offer', body, quoteUrl: url, offer: { percent: 5, wasPence: 12_000 } });
        expect(mail.html).toContain('Your quotation Q-2026-0123: 5% off if you accept by 3 January 2099');
        expect(mail.html).toContain('Review and accept your quotation');
        expect(mail.html).toContain('£114.00');
        expect(mail.html).toMatch(/Was[\s\S]{0,400}£120\.00/);
        expect(mail.html).toContain('Quotation Q-2026-0123 for £114.00 instead of £120.00 if you accept by 3 January 2099.');
        expect(mail.text).toContain(url);
        expect(mail.text).toContain('£114.00 instead of £120.00');
        // The plain expiry reminder has no "Was" row.
        const plain = customerQuoteMail({ q: quote([line(10_000)]), cfg, kind: 'expiry', body: 'Hi', quoteUrl: url });
        expect(plain.html).not.toMatch(/>Was</);
    });
    it('a page opened before the offer is recognised: the quote before it has the earlier fingerprint', () => {
        for (const over of [{}, { discountType: 'percent', discountValue: 10 }, { discountType: 'fixed', discountValue: 1_000 }, { pricesIncludeTax: true }]) {
            const before = quote([line(12_345, { quantity: 2 })], over);
            const after = offered(before);
            expect(quoteVersion(after)).not.toBe(quoteVersion(before));
            expect(quoteVersion(preOfferQuote(after))).toBe(quoteVersion(before));
        }
        // Not applied, or the earlier figures no longer add up: nothing to compare with.
        expect(preOfferQuote(quote([line(10_000)]))).toBeNull();
        expect(preOfferQuote({ ...offered(quote([line(10_000)])), preOfferTotalPence: 12_001 })).toBeNull();
        expect(preOfferQuote({ ...offered(quote([line(10_000)])), preOfferTotalPence: null })).toBeNull();
    });
    it('offers that went out are a webhook event; skipped and failed ones are not', () => {
        expect(WEBHOOK_EVENTS.quote_expiry_offer).toBe('Last-chance price offered');
        expect(TRAIL_TO_WEBHOOK.expiry_offer).toBe('quote_expiry_offer');
        expect(TRAIL_TO_WEBHOOK.expiry_offer_skip).toBeUndefined();
        expect(TRAIL_TO_WEBHOOK.expiry_offer_fail).toBeUndefined();
    });
});
