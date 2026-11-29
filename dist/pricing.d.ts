import { DiscountType, QuoteLineInput } from './types';
/** Round half-up to an integer (money stays in minor units throughout). */
export declare function roundPence(v: number): number;
export interface LineTotals {
    /** after the per-line discount, in the quote's price basis (ex-VAT, or inc. VAT when the quote's prices include tax) */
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
export declare function quoteTotals(lines: QuoteLineInput[], discountType: DiscountType, discountValue: number, vatRate: number, pricesIncludeTax?: boolean): QuoteTotals;
/** The ex-VAT part of a VAT-inclusive amount (integer maths, half-up). */
export declare function netOfGross(grossPence: number, ratePercent: number): number;
export interface TotalsRow {
    label: string;
    pence: number;
    negative?: boolean;
    grand?: boolean;
    muted?: boolean;
}
/**
 * The totals block every customer-facing render shows (quote page, PDF,
 * admin detail). Ex-VAT quotes: Subtotal, Discount, VAT, Total. VAT-inclusive
 * quotes show the lines' gross figures and the VAT the total includes, so the
 * rows add up to what the customer sees on the lines.
 */
export declare function totalsRows(q: {
    pricesIncludeTax?: unknown;
    subTotalPence: unknown;
    discountPence: unknown;
    vatPence: unknown;
    totalPence: unknown;
    vatRate: unknown;
    lines?: Array<{
        totalPence?: unknown;
    }>;
}): TotalsRow[];
/** A quote whose line prices include VAT. */
export declare function isInclusive(q: {
    pricesIncludeTax?: unknown;
} | null | undefined): boolean;
/**
 * The VAT rate for a storefront request: the catalogue lines' own rate (their
 * tax category in the channel's default zone). One quote carries one rate, so
 * when lines differ the rate covering the most value wins and `mixed` tells
 * the caller to flag it for staff. No catalogue rate → the channel default.
 */
export declare function requestVatRate(lines: Array<QuoteLineInput & {
    taxRate?: number | null;
}>, fallback: number): {
    rate: number;
    mixed: boolean;
    rates: number[];
};
export declare function formatMoney(pence: number, currency: string): string;
//# sourceMappingURL=pricing.d.ts.map