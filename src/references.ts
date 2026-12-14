// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * The customer's own references on a quote: their purchase-order (PO) number
 * and their VAT number. Both are optional and both are free text, typed by a
 * member of staff in the admin, by the customer on the quote page or by a
 * shopper on a storefront request form. Every way in cleans them the same
 * way before they are stored: trimmed, control and invisible formatting
 * characters removed, tags removed, length capped. A VAT number keeps only
 * letters, digits, spaces and hyphens. Every way out (page, e-mail, PDF)
 * still escapes them, like any other value.
 *
 * Pure functions, no I/O.
 */

export const PO_NUMBER_MAX = 64;
export const VAT_NUMBER_MAX = 32;

/** Longer input is cut before any cleaning, so a huge value costs nothing. */
const RAW_MAX = 1000;

/** C0 and C1 control characters (line breaks and tabs included): they become a space. */
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g;
/** Invisible formatting characters (soft hyphen, zero-width, bidi overrides, BOM) that can disguise text: removed. */
const INVISIBLE = /[­​-‏‪-‮⁠-⁯﻿]/g;

function capChars(s: string, max: number): string {
    const chars = Array.from(s);
    return chars.length > max ? chars.slice(0, max).join('').trim() : s;
}

/** No tags, no control characters, single spaces, trimmed. */
function baseClean(v: unknown): string {
    if (v === null || v === undefined || typeof v === 'object') return '';
    return String(v).slice(0, RAW_MAX)
        .replace(CONTROL, ' ')
        .replace(INVISIBLE, '')
        .replace(/<[^>]*>/g, '')
        // What is left of a half-open tag.
        .replace(/[<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Short free text as it is stored: trimmed, control and invisible characters
 * and tags removed, single spaces, at most `max` characters ('' when empty).
 */
export function cleanFreeText(v: unknown, max: number): string {
    return capChars(baseClean(v), max);
}

/** A purchase-order number as it is stored ('' when there is none). */
export function cleanPoNumber(v: unknown): string {
    return cleanFreeText(v, PO_NUMBER_MAX);
}

/** A VAT number as it is stored: letters, digits, spaces and hyphens, in upper case ('' when there is none). */
export function cleanVatNumber(v: unknown): string {
    const s = baseClean(v)
        // Dashes pasted from documents count as hyphens.
        .replace(/[‐-―−]/g, '-')
        .replace(/[^A-Za-z0-9 -]/g, '')
        .replace(/\s+/g, ' ')
        .replace(/^[\s-]+|[\s-]+$/g, '')
        .toUpperCase();
    return capChars(s, VAT_NUMBER_MAX).replace(/[\s-]+$/, '');
}

/** '' becomes NULL in the database. */
export function orNull(s: string): string | null {
    return s ? s : null;
}

export interface QuoteReferences {
    poNumber?: string | null;
    customerVatNumber?: string | null;
}

/**
 * The references as label/value rows for display; empty ones are left out.
 * `customer` is the wording on the customer's page, e-mails and PDF ("Your PO
 * number"); `store` is the wording in staff notes and the admin.
 */
export function referenceRows(q: QuoteReferences | null | undefined, audience: 'customer' | 'store'): Array<{ label: string; value: string }> {
    const po = String(q?.poNumber || '').trim();
    const vat = String(q?.customerVatNumber || '').trim();
    return [
        po ? { label: audience === 'customer' ? 'Your PO number' : 'PO number', value: po } : null,
        vat ? { label: 'VAT number', value: vat } : null,
    ].filter((r): r is { label: string; value: string } => !!r);
}

/**
 * What changed between two sets of references, for the activity trail:
 * "PO number 1562/2026; VAT number removed". '' when nothing changed.
 */
export function describeReferenceChange(before: QuoteReferences | null | undefined, after: QuoteReferences): string {
    const out: string[] = [];
    const diff = (label: string, a: unknown, b: unknown) => {
        const x = String(a || '').trim();
        const y = String(b || '').trim();
        if (x === y) return;
        out.push(y ? `${label} ${y}` : `${label} removed`);
    };
    diff('PO number', before?.poNumber, after.poNumber);
    diff('VAT number', before?.customerVatNumber, after.customerVatNumber);
    return out.join('; ');
}

/** Which custom fields the host defines that can carry the references onto an order. */
export interface OrderReferenceFields {
    /** a string custom field `poNumber` on Order */
    poNumber: boolean;
    /** a string custom field `vat` on Address (Vendure copies Address fields onto an order's billing address) */
    vat: boolean;
}

/**
 * Read from the host's Vendure config (`configService.customFields`) at
 * runtime: the plugin is generic, so neither field is assumed to exist.
 */
export function orderReferenceFields(customFields: unknown): OrderReferenceFields {
    const cf: any = customFields || {};
    const has = (list: unknown, name: string) => Array.isArray(list) && list.some((f: any) =>
        !!f && f.name === name && (f.type === 'string' || f.type === 'text') && !f.list);
    return { poNumber: has(cf.Order, 'poNumber'), vat: has(cf.Address, 'vat') };
}

/**
 * The private note a converted draft order gets, so the references are on
 * the order whether or not the host has custom fields for them. '' when the
 * quote has neither.
 */
export function referencesNote(q: QuoteReferences & { reference?: string }, fields?: OrderReferenceFields): string {
    const po = String(q.poNumber || '').trim();
    const vat = String(q.customerVatNumber || '').trim();
    if (!po && !vat) return '';
    const parts: string[] = [];
    if (po) parts.push(`customer PO number ${po}${fields?.poNumber ? ' (also in the order\'s PO number field)' : ''}`);
    if (vat) parts.push(`customer VAT number ${vat}${fields?.vat ? ' (also on the billing address)' : ''}`);
    return `From quotation ${String(q.reference || '').trim() || 'the quote'}: ${parts.join('; ')}.`;
}
