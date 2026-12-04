// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { isInclusive, netOfGross, quoteTotals, requestVatRate, totalsRows } from '../src/pricing';
import { quoteSurchargeFor } from '../src/quote-total';
import { quoteVersion } from '../src/quote-version';

// Q-2026-0001 on ELITE (channel pricesIncludeTax = true): variant 79 × 3 at 17499 and variant 13 × 3 at 10315, inc. VAT.
const q0001 = [
    { productVariantId: 79, description: 'a', quantity: 3, unitPricePence: 17499 },
    { productVariantId: 13, description: 'b', quantity: 3, unitPricePence: 10315 },
    { productVariantId: null, description: 'free text', quantity: 1, unitPricePence: 0 },
];

describe('quoteTotals with prices including VAT', () => {
    it('Q-2026-0001: the total is the basket total, VAT split out, never added', () => {
        const t = quoteTotals(q0001, 'none', 0, 20, true);
        expect(t.totalPence).toBe(83442);
        expect(t.vatPence).toBe(13907); // 83442 − round(83442 / 1.2) = 83442 − 69535
        expect(t.subTotalPence).toBe(69535);
        expect(t.discountPence).toBe(0);
        expect(t.subTotalPence - t.discountPence + t.vatPence).toBe(t.totalPence);
    });
    it('the old behaviour (prices excluding VAT) is unchanged — and is what double-counted Q-2026-0001', () => {
        expect(quoteTotals(q0001, 'none', 0, 20)).toEqual({ subTotalPence: 83442, discountPence: 0, vatPence: 16688, totalPence: 100130 });
        expect(quoteTotals(q0001, 'none', 0, 20, false).totalPence).toBe(100130);
    });
    it('percent discount comes off the gross total; the stored discount is ex-VAT', () => {
        const t = quoteTotals(q0001, 'percent', 10, 20, true);
        expect(t.totalPence).toBe(83442 - 8344); // round(83442 × 10%) = 8344
        expect(t.discountPence).toBe(netOfGross(8344, 20)); // 6953
        expect(t.subTotalPence - t.discountPence + t.vatPence).toBe(t.totalPence);
    });
    it('a fixed discount is an inc-VAT amount and clamps to the total', () => {
        expect(quoteTotals(q0001, 'fixed', 1200, 20, true).totalPence).toBe(83442 - 1200);
        const all = quoteTotals(q0001, 'fixed', 99_999_999, 20, true);
        expect(all.totalPence).toBe(0);
        expect(all.vatPence).toBe(0);
    });
    it('zero and reduced rates', () => {
        expect(quoteTotals(q0001, 'none', 0, 0, true)).toEqual({ subTotalPence: 83442, discountPence: 0, vatPence: 0, totalPence: 83442 });
        const reduced = quoteTotals([{ description: 'x', quantity: 1, unitPricePence: 1100 }], 'none', 0, 10, true);
        expect(reduced).toEqual({ subTotalPence: 1000, discountPence: 0, vatPence: 100, totalPence: 1100 });
    });
    it('netOfGross is exact on round figures and rounds half-up', () => {
        expect(netOfGross(12000, 20)).toBe(10000);
        expect(netOfGross(17499, 20)).toBe(14583); // 14582.5 → 14583
        expect(netOfGross(500, 0)).toBe(500);
    });
});

describe('requestVatRate', () => {
    const line = (id: number | null, qty: number, unit: number, taxRate: number | null) => ({ productVariantId: id, description: 'x', quantity: qty, unitPricePence: unit, taxRate });
    it('uses the catalogue lines’ rate', () => {
        expect(requestVatRate([line(1, 1, 100, 20), line(2, 2, 50, 20)], 17.5)).toEqual({ rate: 20, mixed: false, rates: [20] });
    });
    it('falls back to the default without catalogue rates', () => {
        expect(requestVatRate([line(null, 1, 0, null)], 20)).toEqual({ rate: 20, mixed: false, rates: [] });
        expect(requestVatRate([line(5, 1, 100, null)], 0)).toEqual({ rate: 0, mixed: false, rates: [] });
    });
    it('mixed rates: the rate covering the most value, flagged', () => {
        expect(requestVatRate([line(1, 1, 100, 20), line(2, 1, 900, 5)], 20)).toEqual({ rate: 5, mixed: true, rates: [5, 20] });
    });
});

describe('totalsRows', () => {
    it('ex-VAT quotes keep Subtotal / VAT / Total', () => {
        const rows = totalsRows({ subTotalPence: 10000, discountPence: 0, vatPence: 2000, totalPence: 12000, vatRate: '20.00' });
        expect(rows.map(r => r.label)).toEqual(['Subtotal', 'VAT (20%)', 'Total']);
    });
    it('VAT-inclusive quotes add up on the lines and show the VAT included', () => {
        const t = quoteTotals(q0001, 'fixed', 1442, 20, true);
        const rows = totalsRows({ ...t, vatRate: 20, pricesIncludeTax: 1, lines: [{ totalPence: 52497 }, { totalPence: 30945 }, { totalPence: 0 }] });
        expect(rows).toEqual([
            { label: 'Subtotal (inc. VAT)', pence: 83442 },
            { label: 'Discount', pence: 1442, negative: true },
            { label: 'Total', pence: 82000, grand: true },
            { label: 'Includes VAT (20%)', pence: t.vatPence, muted: true },
        ]);
    });
    it('isInclusive reads booleans and database tinyints', () => {
        expect([true, 1, '1', 'true'].map(v => isInclusive({ pricesIncludeTax: v }))).toEqual([true, true, true, true]);
        expect([false, 0, '0', null, undefined].map(v => isInclusive({ pricesIncludeTax: v }))).toEqual([false, false, false, false, false]);
    });
});

describe('conversion and acceptance with VAT-inclusive quotes', () => {
    it('no reconciling surcharge when the order built from the catalogue matches the quote', () => {
        const t = quoteTotals(q0001.slice(0, 2), 'none', 0, 20, true);
        // Vendure on a prices-include-tax channel: gross = list price; net per line from gross.
        const orderGross = 3 * 17499 + 3 * 10315;
        const orderNet = 3 * netOfGross(17499, 20) + 3 * netOfGross(10315, 20);
        expect(quoteSurchargeFor({ ...t, vatRate: 20, lines: q0001.slice(0, 2) }, { net: orderNet, gross: orderGross })).toBeNull();
    });
    it('the acceptance fingerprint of ex-VAT quotes is unchanged and the flag is part of it', () => {
        const base = { reference: 'Q-1', currency: 'GBP', subTotalPence: 1, discountPence: 0, vatPence: 0, totalPence: 1, vatRate: 20, lines: [] };
        expect(quoteVersion({ ...base, pricesIncludeTax: 0 })).toBe(quoteVersion(base));
        expect(quoteVersion({ ...base, pricesIncludeTax: 1 })).not.toBe(quoteVersion(base));
    });
});
