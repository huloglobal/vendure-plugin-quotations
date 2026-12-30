// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { isInclusive, lineTotal, quoteTotals, QuoteTotals } from './pricing';
import { DiscountType, QuoteLineInput } from './types';

/**
 * The last-chance price (premium): some days before a sent quote expires,
 * a percentage comes off what the customer pays, once, and they are
 * e-mailed. Pure helpers: the maths, the settings' bounds and what the
 * customer is shown. The hourly job lives in pro.service.ts.
 */

export const EXPIRY_OFFER_MIN_PCT = 0.5;
export const EXPIRY_OFFER_MAX_PCT = 50;
export const EXPIRY_OFFER_DEFAULT_PCT = 5;
export const EXPIRY_OFFER_MIN_DAYS = 1;
export const EXPIRY_OFFER_MAX_DAYS = 30;
export const EXPIRY_OFFER_DEFAULT_DAYS = 3;

/** The percentage setting: 0.5–50, two decimals ("7,5" reads as 7.5); anything else is the default. */
export function clampOfferPercent(v: unknown, fallback = EXPIRY_OFFER_DEFAULT_PCT): number {
    const n = typeof v === 'number' ? v : Number(String(v ?? '').trim().replace(',', '.'));
    if (v === null || v === undefined || String(v).trim() === '' || !Number.isFinite(n)) return fallback;
    return Math.min(EXPIRY_OFFER_MAX_PCT, Math.max(EXPIRY_OFFER_MIN_PCT, Math.round(n * 100) / 100));
}

/** How many days before validUntil the offer starts: a whole number of days, 1–30. */
export function clampOfferDays(v: unknown, fallback = EXPIRY_OFFER_DEFAULT_DAYS): number {
    const n = Number(v);
    if (v === null || v === undefined || String(v).trim() === '' || !Number.isFinite(n)) return fallback;
    return Math.min(EXPIRY_OFFER_MAX_DAYS, Math.max(EXPIRY_OFFER_MIN_DAYS, Math.floor(n)));
}

/** "5%", "7.5%", "12.25%". */
export function offerPercentText(p: unknown): string {
    return `${Number(Number(p || 0).toFixed(2))}%`;
}

/** What a quote needs for the maths: its lines, quote-level discount, VAT rate and price basis. */
export interface OfferableQuote {
    lines?: QuoteLineInput[] | any[];
    discountType?: unknown;
    discountValue?: unknown;
    vatRate?: unknown;
    pricesIncludeTax?: unknown;
    totalPence?: unknown;
}

/**
 * The quote-level discount once `percent` more comes off what the customer
 * pays after the discount they already have. `linesPence` is the lines'
 * total after their own line discounts, in the quote's price basis (ex-VAT,
 * or inc. VAT when its prices include tax), as quoteTotals counts it.
 *
 * - none, or a percentage d: a percentage of 100 − (100 − d)(100 − p)/100,
 *   rounded half-up to two decimals (integer maths in hundredths of a
 *   percent, so 12.5% then 7.5% is 19.06%, never 19.059999…).
 * - a fixed amount F (minor units, as quoteTotals clamps it to 0…lines):
 *   F + round((lines − F) × p / 100), still in the quote's own basis.
 *
 * Either way the new discount never exceeds the lines, so the total is
 * never negative.
 */
export function offerDiscount(
    current: { discountType?: unknown; discountValue?: unknown },
    linesPence: number,
    percent: number,
): { discountType: DiscountType; discountValue: number } {
    const lines = Math.max(0, Math.floor(Number(linesPence) || 0));
    const ph = Math.round(clampOfferPercent(percent) * 100);
    if (current.discountType === 'fixed') {
        const f = Math.min(lines, Math.max(0, Math.floor(Number(current.discountValue) || 0)));
        const more = Math.floor(((lines - f) * ph + 5_000) / 10_000);
        return { discountType: 'fixed', discountValue: Math.min(lines, f + more) };
    }
    const d = current.discountType === 'percent' ? Math.min(100, Math.max(0, Number(current.discountValue) || 0)) : 0;
    const dh = Math.round(d * 100);
    // In hundredths of a percent: 10000 − (10000 − d)(10000 − p) / 10000, rounded half-up.
    const left = (10_000 - dh) * (10_000 - ph);
    const nh = Math.floor((100_000_000 - left + 5_000) / 10_000);
    return { discountType: 'percent', discountValue: Math.min(10_000, nh) / 100 };
}

export interface ExpiryOffer {
    discountType: DiscountType;
    discountValue: number;
    /** the quote's figures at the reduced price (quoteTotals: the same basis, VAT split as before) */
    totals: QuoteTotals;
    /** the stored total it replaces */
    wasPence: number;
    /** what the customer saves (wasPence − totals.totalPence), always > 0 */
    savedPence: number;
    /** the percentage taken off (bounds applied) */
    percent: number;
}

/**
 * The quote at its last-chance price: the new quote-level discount (see
 * offerDiscount) and its totals, recomputed with quoteTotals so the stored
 * meaning holds (subTotal − discount + VAT = total, VAT split out of the
 * gross on a VAT-inclusive quote). Lines are never changed. `null` when
 * nothing would come off (an empty quote, a free one, or so little that the
 * reduction rounds to nothing), when the quote would end up costing nothing
 * at all, or when the percentage is not positive.
 */
export function expiryOfferFor(q: OfferableQuote, percent: unknown): ExpiryOffer | null {
    const raw = Number(percent);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const pct = clampOfferPercent(raw);
    const lines = ((q.lines || []) as any[]).map(l => ({
        ...l,
        quantity: Number(l.quantity) || 0,
        unitPricePence: Number(l.unitPricePence) || 0,
        lineDiscountPercent: Number(l.lineDiscountPercent) || 0,
    })) as QuoteLineInput[];
    const linesPence = lines.reduce((s, l) => s + lineTotal(l), 0);
    if (linesPence <= 0) return null;
    const next = offerDiscount({ discountType: q.discountType, discountValue: q.discountValue }, linesPence, pct);
    const totals = quoteTotals(lines, next.discountType, next.discountValue, Number(q.vatRate || 0), isInclusive(q));
    const wasPence = Number(q.totalPence || 0);
    const savedPence = wasPence - totals.totalPence;
    if (!(savedPence > 0) || totals.totalPence <= 0) return null;
    return { ...next, totals, wasPence, savedPence, percent: pct };
}

/**
 * The quote as it was before its last-chance price (same lines, the
 * discount it had), for telling a customer who accepts from a page opened
 * before the offer that the price came down. `null` unless the offer is
 * applied and the earlier figures recompute to the stored earlier total.
 */
export function preOfferQuote(q: any): any | null {
    if (!q || q.expiryOfferPercent == null || q.preOfferTotalPence == null) return null;
    const type: DiscountType = q.preOfferDiscountType === 'percent' || q.preOfferDiscountType === 'fixed' ? q.preOfferDiscountType : 'none';
    const value = Number(q.preOfferDiscountValue || 0);
    const lines = (q.lines || []).map((l: any) => ({
        ...l, quantity: Number(l.quantity) || 0, unitPricePence: Number(l.unitPricePence) || 0, lineDiscountPercent: Number(l.lineDiscountPercent) || 0,
    }));
    const totals = quoteTotals(lines, type, value, Number(q.vatRate || 0), isInclusive(q));
    if (totals.totalPence !== Number(q.preOfferTotalPence)) return null;
    return { ...q, discountType: type, discountValue: value, ...totals };
}

export interface OfferNotice {
    percent: number;
    wasPence: number;
    nowPence: number;
    until: Date;
}

/**
 * What the customer page and PDF say about a last-chance price: shown while
 * the offer is applied (a percentage recorded and the earlier total still
 * above the current one), the quote is open (sent or viewed) and its
 * validity has not ended. A staff edit clears the earlier total, so the
 * notice goes (the reduced price itself stays).
 */
export function offerNotice(q: any, now: Date = new Date()): OfferNotice | null {
    if (!q || q.expiryOfferPercent == null || q.preOfferTotalPence == null) return null;
    if (!['sent', 'viewed'].includes(String(q.status))) return null;
    const percent = Number(q.expiryOfferPercent);
    const wasPence = Number(q.preOfferTotalPence);
    const nowPence = Number(q.totalPence || 0);
    if (!(percent > 0) || !(wasPence > nowPence)) return null;
    const until = q.validUntil ? new Date(q.validUntil) : null;
    if (!until || isNaN(until.getTime()) || until.getTime() <= now.getTime()) return null;
    return { percent, wasPence, nowPence, until };
}
