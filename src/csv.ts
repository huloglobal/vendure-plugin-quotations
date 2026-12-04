// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/** A cell a spreadsheet will not run as a formula: text starting with = + - @ or a tab/CR gets a leading apostrophe. */
export function csvCell(v: unknown): string {
    let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
    if (s !== '' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return s;
}

/** One CSV line (RFC 4180 quoting) of formula-safe cells; the `numeric` columns are written as plain numbers. */
export function csvLine(cells: unknown[], numeric: number[] = []): string {
    return cells.map((c, i) => {
        const s = numeric.includes(i) && typeof c === 'string' && /^-?\d+(\.\d+)?$/.test(c) ? c
            : numeric.includes(i) && typeof c === 'number' && Number.isFinite(c) ? String(c) : csvCell(c);
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(',') + '\r\n';
}

/** Minor units → "1234.56" (or '' for null). */
export function csvAmount(minor: unknown): string {
    if (minor === null || minor === undefined || minor === '') return '';
    const n = Math.round(Number(minor));
    if (!Number.isFinite(n)) return '';
    const sign = n < 0 ? '-' : '';
    const a = Math.abs(n);
    return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}
