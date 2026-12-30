// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import * as crypto from 'crypto';
import { formatMoney, isInclusive } from './pricing';
import { limitFor, ProSettings } from './pro-settings';

/**
 * Discount approval (premium). A quote over a limit (discount percent off
 * list, discount amount, or total; each optional) cannot be sent or marked
 * as sent until an approver has approved exactly this version of it: the
 * approval stores a hash of the lines, discounts, VAT rate, currency and
 * totals, and any later edit makes the hash differ, so the approval no longer
 * counts (the snapshot is invalidated). Test sends are never held, and
 * without premium the gate is off so no quote is ever stuck.
 */

export type ApprovalStatus = 'not_needed' | 'needed' | 'pending' | 'approved' | 'rejected' | 'stale';

/**
 * List value (quantity × unit price, before any discount) and the discount
 * off it, in the quote's minor units and its own price basis: the unit
 * prices are ex-VAT, or inc. VAT when the quote's prices include tax, so the
 * list is compared with what the lines come to after every discount in that
 * same basis (the net, or on a VAT-inclusive quote the total, which is the
 * gross lines less the gross discount). Before 0.14.0 a VAT-inclusive quote
 * was compared with its net, so its VAT counted as discount.
 */
export function discountOffList(q: any): { list: number; amount: number; pct: number } {
    let list = 0;
    for (const l of q.lines || []) list += Number(l.quantity || 0) * Number(l.unitPricePence || 0);
    const after = isInclusive(q)
        ? Number(q.totalPence || 0)
        : Number(q.subTotalPence || 0) - Number(q.discountPence || 0);
    const amount = Math.max(0, list - after);
    return { list, amount, pct: list > 0 ? Math.round((amount / list) * 10000) / 100 : 0 };
}

function pctText(n: number): string {
    return `${Number(n.toFixed(2))}%`;
}

/** Why the quote needs approval (empty: it does not). */
export function approvalReasons(q: any, s: ProSettings): string[] {
    const cur = String(q.currency || 'GBP');
    const d = discountOffList(q);
    const out: string[] = [];
    if (s.approvalMaxPct > 0 && d.pct > s.approvalMaxPct) {
        out.push(`the discount of ${pctText(d.pct)} is over the ${pctText(s.approvalMaxPct)} limit`);
    }
    const maxAmt = limitFor(s.approvalMaxAmount, cur);
    if (maxAmt !== null && d.amount > maxAmt) {
        out.push(`the discount of ${formatMoney(d.amount, cur)} is over the ${formatMoney(maxAmt, cur)} limit`);
    }
    const above = limitFor(s.approvalAbove, cur);
    if (above !== null && Number(q.totalPence || 0) > above) {
        out.push(`the total of ${formatMoney(Number(q.totalPence), cur)} is over ${formatMoney(above, cur)}`);
    }
    return out;
}

export function approvalConfigured(s: ProSettings): boolean {
    return s.approvalMaxPct > 0 || !!s.approvalMaxAmount.trim() || !!s.approvalAbove.trim();
}

/** The version of the quote an approval is for: lines, discounts, VAT rate, currency and totals. */
export function approvalHash(q: any): string {
    const n = (v: any) => Number(v || 0);
    const r2 = (v: any) => Math.round(n(v) * 100) / 100;
    const lines = (q.lines || []).map((l: any) => [l.productVariantId ? Number(l.productVariantId) : 0, String(l.sku || ''),
        String(l.description || ''), n(l.quantity), n(l.unitPricePence), r2(l.lineDiscountPercent), n(l.totalPence)]);
    return crypto.createHash('sha256').update(JSON.stringify({
        lines, discountType: String(q.discountType || 'none'), discountValue: r2(q.discountValue), vatRate: r2(q.vatRate),
        currency: String(q.currency || ''), subTotal: n(q.subTotalPence), discount: n(q.discountPence), vat: n(q.vatPence), total: n(q.totalPence),
    })).digest('hex');
}

/** Where a quote stands, given its approval row (or none). */
export function approvalStatus(q: any, s: ProSettings, row: { state: string; hash: string } | null): ApprovalStatus {
    if (!approvalReasons(q, s).length) return 'not_needed';
    if (!row) return 'needed';
    if (!timingSafeEqualHex(String(row.hash || ''), approvalHash(q))) return 'stale';
    return ['pending', 'approved', 'rejected'].includes(row.state) ? row.state as ApprovalStatus : 'needed';
}

function timingSafeEqualHex(a: string, b: string): boolean {
    const ab = Buffer.from(a); const bb = Buffer.from(b);
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** The message shown when a send or mark-as-sent is held, or null when it may go ahead. */
export function approvalGateMessage(status: ApprovalStatus, reasons: string[]): string | null {
    if (status === 'not_needed' || status === 'approved') return null;
    const why = reasons.join('; ');
    switch (status) {
        case 'pending': return `This quote is waiting for discount approval (${why}). It can be sent once an approver approves it.`;
        case 'rejected': return `Discount approval was rejected for this quote (${why}). Change it and request approval again.`;
        case 'stale': return `This quote changed after approval was given or requested (${why}). Request approval again before sending it.`;
        default: return `This quote needs discount approval before it is sent (${why}). Use "Request approval" on the quote.`;
    }
}

/**
 * Whether `approverEmail` may decide on a quote: an approver (listed, or any
 * SuperAdmin when the list is empty) who did not prepare it, unless they are
 * the only approver and "let the preparer approve" is on.
 */
export function canDecide(opts: {
    approverEmail: string; isSuperAdmin: boolean; settings: ProSettings; preparerEmail: string;
}): { ok: true } | { ok: false; reason: string } {
    const me = String(opts.approverEmail || '').toLowerCase();
    const list = opts.settings.approvers;
    const isApprover = list.length ? list.includes(me) : opts.isSuperAdmin;
    if (!me || !isApprover) return { ok: false, reason: 'You are not an approver for discount approval.' };
    const prep = String(opts.preparerEmail || '').toLowerCase();
    if (prep && prep === me) {
        const sole = list.length === 1 && list[0] === me;
        if (!(sole && opts.settings.approvalSelfSole)) return { ok: false, reason: 'You prepared this quote, so another approver has to approve it.' };
    }
    return { ok: true };
}
