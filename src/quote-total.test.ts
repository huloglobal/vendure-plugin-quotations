// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { orderLinesMatchQuote, quoteSurchargeFor } from './quote-total';

describe('quoteSurchargeFor', () => {
    const q = { totalPence: 16_800, subTotalPence: 14_000, discountPence: 0, vatRate: 20, lines: [{ productVariantId: 1 }, { productVariantId: null }] };

    it('carries the gross gap and the VAT gap as its tax rate', () => {
        // Catalogue line: 10,000 net / 12,000 gross; quote: 14,000 net / 16,800 gross.
        const s = quoteSurchargeFor(q, { net: 10_000, gross: 12_000 })!;
        expect(s.listPrice).toBe(4_800);
        expect(s.taxLines).toHaveLength(1);
        expect(s.taxLines[0].taxRate).toBeCloseTo(20, 10);
    });

    it('follows a catalogue price rise with a smaller (or negative) surcharge', () => {
        const s = quoteSurchargeFor(q, { net: 12_500, gross: 15_000 })!;
        expect(s.listPrice).toBe(1_800);
        const neg = quoteSurchargeFor(q, { net: 20_000, gross: 24_000 })!;
        expect(neg.listPrice).toBe(-7_200);
        expect(neg.taxLines[0].taxRate).toBeCloseTo(20, 10);
    });

    it('needs no surcharge when catalogue lines alone match a quote without free-text lines', () => {
        expect(quoteSurchargeFor({ ...q, lines: [{ productVariantId: 1 }] }, { net: 14_000, gross: 16_800 })).toBeNull();
        // A free-text line keeps the (zero) surcharge so the order shows where the quote came from.
        expect(quoteSurchargeFor(q, { net: 14_000, gross: 16_800 })).toEqual({ listPrice: 0, taxLines: [] });
    });
});

describe('orderLinesMatchQuote', () => {
    it('compares catalogue variants and quantities, ignoring free-text lines and order', () => {
        const quote = [{ productVariantId: 3, quantity: 2 }, { productVariantId: null, quantity: 1 }, { productVariantId: 5, quantity: 1 }];
        expect(orderLinesMatchQuote([{ productVariantId: 5, quantity: 1 }, { productVariantId: '3', quantity: 2 }], quote)).toBe(true);
        expect(orderLinesMatchQuote([{ productVariantId: 3, quantity: 3 }, { productVariantId: 5, quantity: 1 }], quote)).toBe(false);
        expect(orderLinesMatchQuote([{ productVariantId: 3, quantity: 2 }], quote)).toBe(false);
        expect(orderLinesMatchQuote([{ productVariantId: 3, quantity: 2 }, { productVariantId: 5, quantity: 1 }, { productVariantId: 9, quantity: 1 }], quote)).toBe(false);
    });
});
