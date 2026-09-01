import { DiscountType, QuoteLineInput } from './types';
/** Round half-up to an integer (money stays in minor units throughout). */
export declare function roundPence(v: number): number;
export interface LineTotals {
    /** after the per-line discount, ex-VAT */
    totalPence: number;
}
export declare function lineTotal(line: QuoteLineInput): number;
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
export declare function quoteTotals(lines: QuoteLineInput[], discountType: DiscountType, discountValue: number, vatRate: number): QuoteTotals;
export declare function formatMoney(pence: number, currency: string): string;
//# sourceMappingURL=pricing.d.ts.map