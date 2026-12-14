// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Manufacturer part numbers on quote lines.
 *
 * A quote line keeps the variant's SKU (`sku`), and many shops use the SKU
 * for their own purposes: a warehouse or supplier code the customer should
 * not see. With the `partNumbers` option a line also carries a part number
 * (`partNumber`), taken from a ProductVariant custom field when the line is
 * created or priced, or typed by a member of staff. Customers then see the
 * part number with its label ("Part no. EP2-25205"); with `hideSku` a line
 * without one shows no code at all, so the SKU never reaches a customer.
 * Staff see both.
 *
 * Pure functions, no I/O.
 */
import { cleanFreeText } from './references';

export const PART_NUMBER_MAX = 64;
export const DEFAULT_PART_LABEL = 'Part no.';
const LABEL_MAX = 40;

export interface PartNumbersOptions {
    /** The ProductVariant custom field that holds the part number, e.g. `'mpn'`. */
    customField: string;
    /**
     * A regular expression (source text) a catalogue value must match to be
     * used, e.g. `'^[A-Z0-9]{2,4}-\\d{5}$'`. Without it any non-empty value is
     * used. Part numbers typed by staff are not checked against it.
     */
    pattern?: string;
    /** Shown before the part number. Default `'Part no.'`. */
    label?: string;
    /**
     * Never show a line's SKU to customers: a line without a part number then
     * shows no code. Default false (such a line shows its SKU, as before).
     */
    hideSku?: boolean;
}

/** How a line's code is shown. */
export interface PartNumberDisplay {
    label: string;
    hideSku: boolean;
}

/** The `partNumbers` option as the service applies it, after checking it against the host's config. */
export interface ResolvedPartNumbers {
    /** the option is set */
    configured: boolean;
    /** catalogue lines take their part number from the custom field */
    fromCatalogue: boolean;
    customField: string;
    /** the custom field's database column (checked: letters, digits and underscores only) */
    column: string;
    /** a localeString / localeText field, stored on product_variant_translation */
    localized: boolean;
    pattern: RegExp | null;
    display: PartNumberDisplay;
    /** why part numbers are not taken from the catalogue, when configured but off */
    reason?: string;
}

/** A part number as it is stored: trimmed, no control characters or tags, at most 64 characters ('' when none). */
export function cleanPartNumber(v: unknown): string {
    return cleanFreeText(v, PART_NUMBER_MAX);
}

/** The pattern as a RegExp (null = any value), or why it cannot be used. */
export function compilePattern(p: unknown): { re: RegExp | null; error?: string } {
    if (p === undefined || p === null || p === '') return { re: null };
    if (typeof p !== 'string') return { re: null, error: 'partNumbers.pattern must be a string' };
    try {
        return { re: new RegExp(p) };
    } catch (e: any) {
        return { re: null, error: `partNumbers.pattern is not a valid regular expression (${e?.message || e})` };
    }
}

/** A catalogue value that may be shown to customers: cleaned, and matching the pattern when there is one; else ''. */
export function publishablePartNumber(v: unknown, re: RegExp | null): string {
    const s = cleanPartNumber(v);
    if (!s) return '';
    if (re) {
        re.lastIndex = 0;
        if (!re.test(s)) return '';
    }
    return s;
}

/** The display settings from the plugin option (defaults when it is not set). */
export function partDisplay(opts?: Partial<PartNumbersOptions> | null): PartNumberDisplay {
    return {
        label: cleanFreeText(opts?.label, LABEL_MAX) || DEFAULT_PART_LABEL,
        hideSku: opts?.hideSku === true,
    };
}

/**
 * The code a customer sees under a line's description: the part number with
 * its label; else the SKU, as before, unless `hideSku`; else '' (no code).
 * Callers escape it like any other value.
 */
export function customerLineCode(line: { sku?: unknown; partNumber?: unknown } | null | undefined, display: PartNumberDisplay = partDisplay()): string {
    const pn = String(line?.partNumber ?? '').trim();
    if (pn) return `${display.label} ${pn}`;
    if (display.hideSku) return '';
    return String(line?.sku ?? '').trim();
}

/** What staff see: the SKU and the part number, each when set ("SKU P73-08328 · Part no. EP2-25205"). */
export function staffLineCodes(line: { sku?: unknown; partNumber?: unknown } | null | undefined, display: PartNumberDisplay = partDisplay()): string {
    const sku = String(line?.sku ?? '').trim();
    const pn = String(line?.partNumber ?? '').trim();
    return [sku ? `SKU ${sku}` : '', pn ? `${display.label} ${pn}` : ''].filter(Boolean).join(' · ');
}

/** Custom field types that hold text (`localeString` / `localeText` live on the translation table). */
const TEXT_TYPES = ['string', 'text', 'localeString', 'localeText'];

/**
 * Whether the host defines `name` as a ProductVariant custom field the plugin
 * can read as text: a single (not list), unencrypted string or text field.
 */
export function checkVariantCustomField(customFields: unknown, name: unknown): { ok: boolean; localized: boolean; reason?: string } {
    const field = String(name ?? '').trim();
    if (!field) return { ok: false, localized: false, reason: 'partNumbers.customField is empty' };
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,50}$/.test(field)) return { ok: false, localized: false, reason: `partNumbers.customField "${field}" is not a valid custom field name` };
    const list = (customFields as any)?.ProductVariant;
    const def = Array.isArray(list) ? list.find((f: any) => f && f.name === field) : undefined;
    if (!def) return { ok: false, localized: false, reason: `"${field}" is not a ProductVariant custom field in this Vendure config` };
    if (!TEXT_TYPES.includes(def.type)) return { ok: false, localized: false, reason: `ProductVariant custom field "${field}" is of type ${def.type}, not a string or text field` };
    if (def.list) return { ok: false, localized: false, reason: `ProductVariant custom field "${field}" is a list field` };
    if (def.secret) return { ok: false, localized: false, reason: `ProductVariant custom field "${field}" is a secret (encrypted) field` };
    return { ok: true, localized: def.type === 'localeString' || def.type === 'localeText' };
}

/**
 * The database column Vendure gives a custom field under TypeORM's default
 * naming strategy: `customFields` + the name in title case, i.e. the first
 * letter capitalised and the rest lower-cased (`mpn` → `customFieldsMpn`,
 * `poNumber` → `customFieldsPonumber`). The service asks TypeORM's entity
 * metadata first, so a host with its own naming strategy is covered too;
 * this is the fallback.
 */
export function customFieldColumn(name: string): string {
    return 'customFields' + String(name).replace(/\w\S*/g, t => t.charAt(0).toUpperCase() + t.slice(1).toLowerCase());
}

/** A column name that is safe to put between backticks in SQL. */
export function isSafeColumn(name: unknown): name is string {
    return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name);
}

/**
 * Pick one value per variant from translation rows (localized custom
 * fields): the first language in `prefer` that has a usable value, else any.
 */
export function pickTranslated(rows: Array<{ languageCode?: unknown; partNumber?: unknown }>, prefer: string[], re: RegExp | null): string {
    const usable = rows.map(r => ({ lang: String(r.languageCode || ''), value: publishablePartNumber(r.partNumber, re) })).filter(r => r.value);
    for (const lang of prefer) {
        const hit = usable.find(r => r.lang === lang);
        if (hit) return hit.value;
    }
    return usable[0]?.value || '';
}

/** A line as the service passes it through: `partNumber` undefined = not given by the caller. */
export interface PartLine {
    productVariantId?: number | null;
    partNumber?: string | null;
}

/**
 * Carry the stored part numbers over to an edit that does not send them (an
 * older admin page or an API client that does not know the field): a line
 * left without `partNumber` keeps the one stored on the line at the same
 * position for the same variant. A line that sends one keeps what it sent.
 */
export function carryPartNumbers<T extends PartLine>(lines: T[], previous: Array<{ productVariantId?: unknown; partNumber?: unknown }> | null | undefined): T[] {
    if (!previous?.length) return lines;
    return lines.map((l, i) => {
        if (l.partNumber !== undefined) return l;
        const before = previous[i];
        if (!before) return l;
        const sameVariant = (Number(before.productVariantId) || null) === (Number(l.productVariantId) || null);
        const kept = cleanPartNumber(before.partNumber);
        return sameVariant && kept ? { ...l, partNumber: kept } : l;
    });
}
