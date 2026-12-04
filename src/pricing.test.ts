// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, it, expect } from 'vitest';
import { lineTotal } from './pricing';

describe('pricing rounding uses integer arithmetic', () => {
    it.each([
        [33, 3, 1999, Math.round((3 * 1999 * 67) / 100)],
        [12.5, 1, 1000, 875],
        [66.67, 2, 500, Math.round((2 * 500 * (100 - 66.67)) / 100)],
        [0, 7, 999, 6993],
        [100, 4, 250, 0],
    ])('line with %s%% discount', (disc, qty, unit, expected) => {
        expect(lineTotal({ description: 'x', quantity: qty, unitPricePence: unit, lineDiscountPercent: disc } as any)).toBe(expected);
    });
});
