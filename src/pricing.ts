// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { DiscountType, QuoteLineInput } from './types';

/** Round half-up to an integer (money stays in minor units throughout). */
export function roundPence(v: number): number {
    return Math.round(v + Number.EPSILON);
}

export interface LineTotals {
    /** after the per-line discount, in the quote's price basis (ex-VAT, or inc. VAT when the quote's prices include tax) */
    totalPence: number;
}

export function lineTotal(line: QuoteLineInput): number {
    const qty = Math.max(0, Math.floor(line.quantity || 0));
    const unit = Math.max(0, Math.floor(line.unitPricePence || 0));
    const disc = Math.min(100, Math.max(0, Number(line.lineDiscountPercent || 0)));
    // Integer arithmetic before the single rounding step: (1 - 33/100) is not exactly 0.67 in floating point.
    return Math.round((qty * unit * (100 - disc)) / 100);
}

export interface QuoteTotals {
    subTotalPence: number;
    discountPence: number;
    vatPence: number;
    totalPence: number;
}

/**
 * Prices excluding VAT (`pricesIncludeTax` false, the default):
 *   subtotal (Σ discounted lines, ex-VAT)
 *   − quote-level discount (percent of subtotal, or fixed pence, clamped)
 *   + VAT on the discounted amount
 *
 * Prices including VAT (`pricesIncludeTax` true — a Vendure channel with
 * "prices include tax", where the variant price already carries VAT): the
 * lines and a fixed discount are gross, the total is Σ gross lines − gross
 * discount exactly (so it matches the basket and the order Vendure would
 * build), and the VAT inside it is split out: net = round(total ÷ (1 + rate)),
 * VAT = total − net. VAT is never added on top.
 *
 * Either way the stored figures keep one meaning: `subTotalPence` and
 * `discountPence` are ex-VAT, `vatPence` is the VAT and `totalPence` the
 * amount payable, so subTotal − discount + VAT = total.
 */
export function quoteTotals(
    lines: QuoteLineInput[],
    discountType: DiscountType,
    discountValue: number,
    vatRate: number,
    pricesIncludeTax = false,
): QuoteTotals {
    const linesPence = lines.reduce((s, l) => s + lineTotal(l), 0);
    let discountOnLines = 0;
    if (discountType === 'percent') {
        const pct = Math.min(100, Math.max(0, Number(discountValue || 0)));
        discountOnLines = Math.round((linesPence * pct) / 100);
    } else if (discountType === 'fixed') {
        discountOnLines = Math.min(linesPence, Math.max(0, Math.floor(discountValue || 0)));
    }
    const rate = Math.min(100, Math.max(0, Number(vatRate || 0)));
    if (!pricesIncludeTax) {
        const netPence = linesPence - discountOnLines;
        const vatPence = Math.round((netPence * rate) / 100);
        return { subTotalPence: linesPence, discountPence: discountOnLines, vatPence, totalPence: netPence + vatPence };
    }
    const totalPence = linesPence - discountOnLines;
    const netPence = netOfGross(totalPence, rate);
    const discountPence = netOfGross(discountOnLines, rate);
    return { subTotalPence: netPence + discountPence, discountPence, vatPence: totalPence - netPence, totalPence };
}

/** The ex-VAT part of a VAT-inclusive amount (integer maths, half-up). */
export function netOfGross(grossPence: number, ratePercent: number): number {
    const rate = Math.min(100, Math.max(0, Number(ratePercent || 0)));
    if (!rate) return grossPence;
    // ×100 first so 20% stays exact: 1749900 / 120 instead of 17499 / 1.2.
    return Math.round((grossPence * 100) / (100 + rate) + Number.EPSILON);
}

export interface TotalsRow { label: string; pence: number; negative?: boolean; grand?: boolean; muted?: boolean }

/**
 * The totals block every customer-facing render shows (quote page, PDF,
 * admin detail). Ex-VAT quotes: Subtotal, Discount, VAT, Total. VAT-inclusive
 * quotes show the lines' gross figures and the VAT the total includes, so the
 * rows add up to what the customer sees on the lines.
 */
export function totalsRows(q: { pricesIncludeTax?: unknown; subTotalPence: unknown; discountPence: unknown; vatPence: unknown; totalPence: unknown; vatRate: unknown; lines?: Array<{ totalPence?: unknown }> }): TotalsRow[] {
    const n = (v: unknown) => Number(v || 0);
    const pct = `${Number(q.vatRate || 0).toFixed(2).replace(/\.?0+$/, '')}%`;
    if (!isInclusive(q)) {
        const rows: TotalsRow[] = [{ label: 'Subtotal', pence: n(q.subTotalPence) }];
        if (n(q.discountPence) > 0) rows.push({ label: 'Discount', pence: n(q.discountPence), negative: true });
        rows.push({ label: `VAT (${pct})`, pence: n(q.vatPence) });
        rows.push({ label: 'Total', pence: n(q.totalPence), grand: true });
        return rows;
    }
    const linesGross = (q.lines || []).reduce((s, l) => s + n(l.totalPence), 0);
    const discountGross = Math.max(0, linesGross - n(q.totalPence));
    const rows: TotalsRow[] = [{ label: 'Subtotal (inc. VAT)', pence: linesGross }];
    if (discountGross > 0) rows.push({ label: 'Discount', pence: discountGross, negative: true });
    rows.push({ label: 'Total', pence: n(q.totalPence), grand: true });
    rows.push({ label: `Includes VAT (${pct})`, pence: n(q.vatPence), muted: true });
    return rows;
}

/** A quote whose line prices include VAT. */
export function isInclusive(q: { pricesIncludeTax?: unknown } | null | undefined): boolean {
    const v = q?.pricesIncludeTax;
    return v === true || v === 1 || v === '1' || v === 'true';
}

/**
 * The VAT rate for a storefront request: the catalogue lines' own rate (their
 * tax category in the channel's default zone). One quote carries one rate, so
 * when lines differ the rate covering the most value wins and `mixed` tells
 * the caller to flag it for staff. No catalogue rate → the channel default.
 */
export function requestVatRate(
    lines: Array<QuoteLineInput & { taxRate?: number | null }>,
    fallback: number,
): { rate: number; mixed: boolean; rates: number[] } {
    const weight = new Map<number, number>();
    for (const l of lines) {
        if (!l.productVariantId || l.taxRate == null || !Number.isFinite(Number(l.taxRate))) continue;
        const r = Number(l.taxRate);
        weight.set(r, (weight.get(r) || 0) + lineTotal(l));
    }
    const rates = [...weight.keys()].sort((a, b) => a - b);
    if (!rates.length) return { rate: Number(fallback) || 0, mixed: false, rates };
    const rate = [...weight.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
    return { rate, mixed: rates.length > 1, rates };
}

const CURRENCY_SYMBOLS: Record<string, string> = {
    GBP: '£', USD: '$', EUR: '€', AUD: 'A$', CAD: 'C$', NZD: 'NZ$', CHF: 'CHF ', SEK: 'kr ',
};

export function formatMoney(pence: number, currency: string): string {
    const sym = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
    const sign = pence < 0 ? '−' : '';
    return `${sign}${sym}${(Math.abs(pence) / 100).toFixed(2)}`;
}
