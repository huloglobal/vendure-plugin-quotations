// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import * as crypto from 'crypto';
import { isInclusive } from './pricing';

/**
 * Fingerprint of everything a customer agrees to when they accept: the
 * lines (with their part numbers), money, VAT, notes and terms. The public quote page embeds it in
 * the accept form and `respond()` refuses an acceptance whose fingerprint
 * no longer matches, so a quote repriced or reworded after the customer
 * opened it can never be recorded as accepted on the strength of the
 * version they actually saw.
 */
export function quoteVersion(q: any): string {
    const n = (v: any) => Number(v || 0);
    const payload = JSON.stringify([
        q.reference, q.currency, n(q.subTotalPence), n(q.discountPence), n(q.vatPence), n(q.totalPence), n(q.vatRate),
        q.customerName || '', q.customerCompany || '', q.notes || '', q.terms || '',
        (q.lines || []).map((l: any) => [l.productVariantId || null, l.sku || '', l.description || '', n(l.quantity),
            n(l.unitPricePence), n(l.lineDiscountPercent), n(l.totalPence),
            // The part number the customer sees, appended only when the line has one: lines without keep their fingerprint.
            ...(String(l.partNumber || '').trim() ? [String(l.partNumber).trim()] : [])]),
        // Appended only when set, so the fingerprint of every ex-VAT quote is unchanged.
        ...(isInclusive(q) ? ['inc-vat'] : []),
    ]);
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
}
