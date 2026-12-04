// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injector, Logger, OrderProcess, OrderState } from '@vendure/core';

const loggerCtx = 'Quotations';

export interface QuoteSurcharge {
    listPrice: number;
    taxLines: Array<{ description: string; taxRate: number }>;
}

/**
 * The surcharge that brings an order whose catalogue lines come to `base`
 * (net and gross, without the quote surcharge and without shipping) to the
 * quote's exact figures. It carries the gross difference (so the total is
 * exact) and the VAT difference as its tax rate (so the order's net/VAT split
 * matches the quote instead of booking the gap as tax-free).
 * `null` when no surcharge is needed.
 */
export function quoteSurchargeFor(
    q: { totalPence: unknown; subTotalPence: unknown; discountPence: unknown; vatRate: unknown; lines?: any[] },
    base: { net: number; gross: number },
): QuoteSurcharge | null {
    const deltaGross = Number(q.totalPence) - Number(base.gross || 0);
    const deltaNet = (Number(q.subTotalPence) - Number(q.discountPence)) - Number(base.net || 0);
    const deltaTax = deltaGross - deltaNet;
    const rate = deltaNet !== 0 ? (deltaTax / deltaNet) * 100 : NaN;
    const taxLines = deltaTax !== 0 && Number.isFinite(rate) && rate > 0 && rate <= 100
        ? [{ description: `VAT ${Number(q.vatRate)}%`, taxRate: rate }] : [];
    if (deltaGross === 0 && !(q.lines || []).some((l: any) => !l.productVariantId)) return null;
    return { listPrice: deltaGross, taxLines };
}

/** `true` when the order still holds exactly the quote's catalogue lines (variant and quantity). */
export function orderLinesMatchQuote(
    orderLines: Array<{ productVariantId?: unknown; quantity?: unknown }>,
    quoteLines: Array<{ productVariantId?: unknown; quantity?: unknown }>,
): boolean {
    const tally = (rows: Array<{ productVariantId?: unknown; quantity?: unknown }>) => {
        const m = new Map<string, number>();
        for (const r of rows) {
            if (r.productVariantId == null || r.productVariantId === '') continue;
            const qty = Number(r.quantity) || 0;
            if (qty <= 0) continue;
            const k = String(r.productVariantId);
            m.set(k, (m.get(k) || 0) + qty);
        }
        return m;
    };
    const a = tally(orderLines);
    const b = tally(quoteLines);
    if (a.size !== b.size) return false;
    for (const [k, v] of a) if (b.get(k) !== v) return false;
    return true;
}

/** What the order process needs from QuotationService (kept narrow for tests). */
export interface QuotedTotalKeeper {
    keepQuotedTotal(ctx: any, order: any): Promise<unknown>;
}

/**
 * Vendure 3.8 recalculates every order, draft orders included, when it moves
 * to ArrangingPayment. A draft order converted from a quote would then pick
 * up catalogue price or promotion changes made after the conversion and stop
 * matching the price the customer accepted. This process re-balances the
 * quote surcharge right after that recalculation, inside the same
 * transaction. On Vendure 3.5 to 3.7 there is no recalculation and the
 * totals already match, so it changes nothing there.
 */
export function quotedTotalOrderProcess(resolve: (injector: Injector) => QuotedTotalKeeper): OrderProcess<OrderState> {
    let keeper: QuotedTotalKeeper | undefined;
    return {
        init(injector: Injector) {
            keeper = resolve(injector);
        },
        async onTransitionEnd(fromState, toState, data) {
            if (fromState !== 'Draft' || toState !== 'ArrangingPayment' || !keeper) return;
            try {
                await keeper.keepQuotedTotal(data.ctx, data.order);
            } catch (e: any) {
                // Never let the order leave Draft at a price other than the quote's.
                Logger.error(`Could not keep the quoted total of order ${data.order?.code}: ${e?.message || e}`, loggerCtx);
                throw e;
            }
        },
    };
}
