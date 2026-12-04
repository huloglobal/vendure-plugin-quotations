// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { formatMoney, lineTotal, quoteTotals } from '../src/pricing';

describe('lineTotal', () => {
    it('qty × unit', () => {
        expect(lineTotal({ description: 'x', quantity: 3, unitPricePence: 10315 })).toBe(30945);
    });
    it('applies per-line discount with rounding', () => {
        expect(lineTotal({ description: 'x', quantity: 7, unitPricePence: 4532, lineDiscountPercent: 10 })).toBe(28552); // 31724 × 0.9 = 28551.6 → 28552
    });
    it('clamps hostile input', () => {
        expect(lineTotal({ description: 'x', quantity: -5, unitPricePence: -100, lineDiscountPercent: 200 })).toBe(0);
    });
});

describe('quoteTotals', () => {
    const lines = [
        { description: 'a', quantity: 2, unitPricePence: 10000 }, // 20000
        { description: 'b', quantity: 1, unitPricePence: 5000, lineDiscountPercent: 50 }, // 2500
    ];
    it('no discount + 20% VAT', () => {
        const t = quoteTotals(lines, 'none', 0, 20);
        expect(t).toEqual({ subTotalPence: 22500, discountPence: 0, vatPence: 4500, totalPence: 27000 });
    });
    it('percent discount applies before VAT', () => {
        const t = quoteTotals(lines, 'percent', 10, 20);
        expect(t.discountPence).toBe(2250);
        expect(t.vatPence).toBe(4050); // (22500-2250) × 0.2
        expect(t.totalPence).toBe(24300);
    });
    it('fixed discount clamps to subtotal', () => {
        const t = quoteTotals(lines, 'fixed', 99999999, 20);
        expect(t.discountPence).toBe(22500);
        expect(t.totalPence).toBe(0);
    });
    it('zero VAT works (exports / reverse charge)', () => {
        const t = quoteTotals(lines, 'none', 0, 0);
        expect(t.vatPence).toBe(0);
        expect(t.totalPence).toBe(22500);
    });
});

describe('formatMoney', () => {
    it('formats known + unknown currencies and negatives', () => {
        expect(formatMoney(30945, 'GBP')).toBe('£309.45');
        expect(formatMoney(-500, 'USD')).toBe('−$5.00');
        expect(formatMoney(1000, 'JPY')).toBe('JPY 10.00');
    });
});
