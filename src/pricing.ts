import { DiscountType, QuoteLineInput } from './types';

/** Round half-up to an integer (money stays in minor units throughout). */
export function roundPence(v: number): number {
    return Math.round(v + Number.EPSILON);
}

export interface LineTotals {
    /** after the per-line discount, ex-VAT */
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
 * subtotal (Σ discounted lines, ex-VAT)
 *   − quote-level discount (percent of subtotal, or fixed pence, clamped)
 *   + VAT on the discounted amount
 */
export function quoteTotals(
    lines: QuoteLineInput[],
    discountType: DiscountType,
    discountValue: number,
    vatRate: number,
): QuoteTotals {
    const subTotalPence = lines.reduce((s, l) => s + lineTotal(l), 0);
    let discountPence = 0;
    if (discountType === 'percent') {
        const pct = Math.min(100, Math.max(0, Number(discountValue || 0)));
        discountPence = Math.round((subTotalPence * pct) / 100);
    } else if (discountType === 'fixed') {
        discountPence = Math.min(subTotalPence, Math.max(0, Math.floor(discountValue || 0)));
    }
    const netPence = subTotalPence - discountPence;
    const rate = Math.min(100, Math.max(0, Number(vatRate || 0)));
    const vatPence = Math.round((netPence * rate) / 100);
    return { subTotalPence, discountPence, vatPence, totalPence: netPence + vatPence };
}

const CURRENCY_SYMBOLS: Record<string, string> = {
    GBP: '£', USD: '$', EUR: '€', AUD: 'A$', CAD: 'C$', NZD: 'NZ$', CHF: 'CHF ', SEK: 'kr ',
};

export function formatMoney(pence: number, currency: string): string {
    const sym = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
    const sign = pence < 0 ? '−' : '';
    return `${sign}${sym}${(Math.abs(pence) / 100).toFixed(2)}`;
}
