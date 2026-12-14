// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { RequestContext, VendureEvent } from '@vendure/core';

/**
 * What happened to a quote. Every entry on a quote's activity trail that
 * changes what the customer or the store can do is published on Vendure's
 * EventBus as a {@link QuotationEvent} with one of these types.
 */
export type QuotationEventType =
    | 'created'
    | 'requested'
    | 'updated'
    | 'sent'
    | 'viewed'
    | 'accepted'
    | 'declined'
    | 'expired'
    | 'cancelled'
    | 'converted'
    | 'paid'
    | 'payment'
    | 'approval'
    | 'followup'
    | 'deleted';

/** The trail entry types that become EventBus events (comments, acknowledgements and the like stay on the trail only). */
export const PUBLISHED_EVENT_TYPES: ReadonlySet<string> = new Set<QuotationEventType>([
    'created', 'requested', 'updated', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'cancelled',
    'converted', 'paid', 'payment', 'approval', 'followup', 'deleted',
]);

/** One line of the quote: the SKU and the manufacturer part number ('' when none) both, for the store's own systems. */
export interface QuotationEventLine {
    productVariantId: number | null;
    sku: string;
    partNumber: string;
    description: string;
    quantity: number;
    unitPricePence: number;
    lineDiscountPercent: number;
    totalPence: number;
}

/** A small, stable picture of the quote at the time of the event (no token, no internal notes). */
export interface QuotationEventQuote {
    id: number;
    channelId: number;
    reference: string;
    status: string;
    customerId: number | null;
    customerName: string;
    customerEmail: string;
    customerCompany: string;
    /** the customer's purchase-order number ('' when none) */
    poNumber: string;
    /** the customer's VAT number ('' when none) */
    customerVatNumber: string;
    currency: string;
    subTotalPence: number;
    discountPence: number;
    vatPence: number;
    totalPence: number;
    validUntil: string | null;
    sentAt: string | null;
    paidAt: string | null;
    convertedOrderId: number | null;
    preparedByName: string;
    preparedByEmail: string;
    requestSource: string;
    /** the quote's lines, in order (empty when they were not loaded) */
    lines: QuotationEventLine[];
}

export function eventQuote(q: any): QuotationEventQuote {
    const iso = (v: any) => (v ? new Date(v).toISOString() : null);
    return {
        id: Number(q.id),
        channelId: Number(q.channelId),
        reference: String(q.reference || ''),
        status: String(q.status || ''),
        customerId: q.customerId ? Number(q.customerId) : null,
        customerName: String(q.customerName || ''),
        customerEmail: String(q.customerEmail || ''),
        customerCompany: String(q.customerCompany || ''),
        poNumber: String(q.poNumber || ''),
        customerVatNumber: String(q.customerVatNumber || ''),
        currency: String(q.currency || ''),
        subTotalPence: Number(q.subTotalPence || 0),
        discountPence: Number(q.discountPence || 0),
        vatPence: Number(q.vatPence || 0),
        totalPence: Number(q.totalPence || 0),
        validUntil: iso(q.validUntil),
        sentAt: iso(q.sentAt),
        paidAt: iso(q.paidAt),
        convertedOrderId: q.convertedOrderId ? Number(q.convertedOrderId) : null,
        preparedByName: String(q.preparedByName || ''),
        preparedByEmail: String(q.preparedByEmail || ''),
        requestSource: String(q.requestSource || ''),
        lines: (Array.isArray(q.lines) ? q.lines : []).map((l: any) => ({
            productVariantId: l.productVariantId ? Number(l.productVariantId) : null,
            sku: String(l.sku || ''),
            partNumber: String(l.partNumber || ''),
            description: String(l.description || ''),
            quantity: Number(l.quantity || 0),
            unitPricePence: Number(l.unitPricePence || 0),
            lineDiscountPercent: Number(l.lineDiscountPercent || 0),
            totalPence: Number(l.totalPence || 0),
        })),
    };
}

/**
 * Published on Vendure's EventBus whenever a quote moves: created, requested
 * from the storefront, sent (or marked as sent), opened, accepted, declined,
 * expired, cancelled, converted, paid, and the approval / payment / follow-up
 * steps. Subscribe with
 * `eventBus.ofType(QuotationEvent).pipe(filter(e => e.type === 'accepted'))`.
 */
export class QuotationEvent extends VendureEvent {
    constructor(
        public ctx: RequestContext,
        public type: QuotationEventType,
        public quote: QuotationEventQuote,
        /** The trail text, e.g. `Accepted by "Jane Buyer"`. */
        public detail: string,
        /** Who did it: an administrator id, the customer's e-mail address, or '' for the system. */
        public actor: string,
    ) {
        super();
    }
}
