import * as crypto from 'crypto';

/**
 * Fingerprint of everything a customer agrees to when they accept: the
 * lines, money, VAT, notes and terms. The public quote page embeds it in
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
            n(l.unitPricePence), n(l.lineDiscountPercent), n(l.totalPence)]),
    ]);
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
}
