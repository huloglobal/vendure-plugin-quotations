// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import * as zlib from 'zlib';
import { offerNotice } from './expiry-offer';
import { customerLineCode, partDisplay, PartNumberDisplay } from './part-numbers';
import { formatMoney, isInclusive, totalsRows } from './pricing';
import { referenceRows } from './references';
import { QuoteChannelConfig } from './types';

/**
 * A small dependency-free PDF writer (A4, the built-in Helvetica fonts,
 * WinAnsi text) and the quotation layout on top of it. No external library,
 * no network: the PDF is built in memory from the quote row.
 *
 * The built-in fonts cover English and the other Western European languages
 * (Windows-1252). Other Latin letters print without their accents (Ł as L),
 * and other scripts as "?"; the customer's quote page shows every language.
 */

const W = 595.28;
const H = 841.89;
const M = 42;

/** Helvetica advance widths (1/1000 em) for ASCII 32–126. */
const WIDTHS = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

/** Windows-1252 bytes 0x80–0x9F that differ from Latin-1. */
const CP1252_HIGH: Record<string, number> = {
    '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a,
    '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97,
    '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};

function plain(s: string): string {
    return String(s ?? '').replace(/[−]/g, '-').replace(/[   ]/g, ' ');
}

function byteFor(ch: string): number | null {
    const c = ch.codePointAt(0)!;
    if (c === 9 || c === 10 || c === 13 || (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff)) return c;
    return CP1252_HIGH[ch] ?? null;
}

/** Text as Windows-1252 bytes: letters the fonts lack lose their accents, anything else becomes "?". */
export function encodeWinAnsi(s: string): Buffer {
    const out: number[] = [];
    for (const ch of plain(s)) {
        let b = byteFor(ch);
        if (b === null) {
            const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
            const map: Record<string, string> = { 'Ł': 'L', 'ł': 'l', 'Đ': 'D', 'đ': 'd', 'ı': 'i', 'ß': 'ss' };
            const alt = map[ch] ?? (base !== ch ? base : '');
            const bytes = [...alt].map(byteFor);
            if (alt && bytes.every(x => x !== null)) { out.push(...(bytes as number[])); continue; }
            b = 0x3f;
        }
        out.push(b);
    }
    return Buffer.from(out);
}

export function textWidth(s: string, size: number, bold = false): number {
    let w = 0;
    for (const b of encodeWinAnsi(s)) w += b >= 32 && b <= 126 ? WIDTHS[b - 32] : 556;
    return (w * size) / 1000 * (bold ? 1.06 : 1);
}

function pdfString(s: string): string {
    const bytes = encodeWinAnsi(String(s).replace(/[\r\n]+/g, ' '));
    let out = '';
    for (const b of bytes) {
        if (b === 0x5c || b === 0x28 || b === 0x29) out += '\\' + String.fromCharCode(b);
        else if (b < 32 || b > 126) out += '\\' + b.toString(8).padStart(3, '0');
        else out += String.fromCharCode(b);
    }
    return out;
}

function rgb(hex: string): string {
    let h = String(hex || '').replace(/^#/, '');
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    if (!/^[0-9a-fA-F]{6}$/.test(h)) h = '1d4ed8';
    const n = (i: number) => (parseInt(h.slice(i, i + 2), 16) / 255).toFixed(3);
    return `${n(0)} ${n(2)} ${n(4)}`;
}

const f2 = (n: number) => n.toFixed(2);

export function wrapText(s: string, width: number, size: number, bold = false): string[] {
    const out: string[] = [];
    for (const para of String(s ?? '').split(/\r?\n/)) {
        let line = '';
        for (let word of para.trim().split(/\s+/)) {
            const tryLine = line === '' ? word : `${line} ${word}`;
            if (textWidth(tryLine, size, bold) <= width) { line = tryLine; continue; }
            if (line !== '') out.push(line);
            // A single word wider than the column is cut.
            while (textWidth(word, size, bold) > width && [...word].length > 1) {
                const chars = [...word];
                let cut = chars.length;
                while (cut > 1 && textWidth(chars.slice(0, cut).join(''), size, bold) > width) cut--;
                out.push(chars.slice(0, cut).join(''));
                word = chars.slice(cut).join('');
            }
            line = word;
        }
        out.push(line);
    }
    return out;
}

class PdfWriter {
    pages: string[] = [];
    cur = '';
    y = 0;
    footer: string[] = [];

    text(x: number, y: number, s: string, size = 10, bold = false, color = '#1f2937') {
        this.cur += `BT ${rgb(color)} rg /${bold ? 'F2' : 'F1'} ${f2(size)} Tf ${f2(x)} ${f2(H - y)} Td (${pdfString(s)}) Tj ET\n`;
    }
    textRight(xRight: number, y: number, s: string, size = 10, bold = false, color = '#1f2937') {
        this.text(xRight - textWidth(s, size, bold), y, s, size, bold, color);
    }
    rect(x: number, y: number, w: number, h: number, color: string) {
        this.cur += `${rgb(color)} rg ${f2(x)} ${f2(H - y - h)} ${f2(w)} ${f2(h)} re f\n`;
    }
    hline(y: number, color = '#e5e7eb', wd = 0.8, x1 = M, x2 = W - M) {
        this.cur += `${rgb(color)} RG ${f2(wd)} w ${f2(x1)} ${f2(H - y)} m ${f2(x2)} ${f2(H - y)} l S\n`;
    }
    newPage() {
        if (this.cur !== '') this.pages.push(this.cur);
        this.cur = '';
        this.y = M;
    }
    ensure(h: number) {
        if (this.y + h > H - 70) this.newPage();
    }

    output(): Buffer {
        if (this.cur !== '') { this.pages.push(this.cur); this.cur = ''; }
        const n = this.pages.length;
        const line = this.footer.filter(Boolean).join('  ·  ');
        this.pages = this.pages.map((p, i) => {
            this.cur = '';
            const fy = H - 40;
            this.hline(fy - 12, '#e5e7eb', 0.5);
            if (line) wrapText(line, W - 2 * M - 60, 7.5).slice(0, 2).forEach((fl, k) => this.text(M, fy + k * 10, fl, 7.5, false, '#6b7280'));
            this.textRight(W - M, fy, `Page ${i + 1} of ${n}`, 7.5, false, '#6b7280');
            return p + this.cur;
        });
        this.cur = '';
        const objs: Buffer[] = [];
        const first = 5;
        const kids = this.pages.map((_, i) => `${first + 2 * i} 0 R`).join(' ');
        objs[1] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
        objs[2] = Buffer.from(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`, 'latin1');
        objs[3] = Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', 'latin1');
        objs[4] = Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>', 'latin1');
        this.pages.forEach((content, i) => {
            const pid = first + 2 * i;
            const z = zlib.deflateSync(Buffer.from(content, 'latin1'));
            objs[pid] = Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f2(W)} ${f2(H)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pid + 1} 0 R >>`, 'latin1');
            objs[pid + 1] = Buffer.concat([Buffer.from(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream', 'latin1')]);
        });
        const d = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const info = objs.length;
        objs[info] = Buffer.from(`<< /Producer (HULO Quotations) /CreationDate (D:${d}Z) >>`, 'latin1');
        const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
        let len = chunks[0].length;
        const offsets: number[] = [];
        for (let i = 1; i < objs.length; i++) {
            offsets[i] = len;
            const c = Buffer.concat([Buffer.from(`${i} 0 obj\n`, 'latin1'), objs[i], Buffer.from('\nendobj\n', 'latin1')]);
            chunks.push(c);
            len += c.length;
        }
        const size = objs.length;
        let xref = `xref\n0 ${size}\n0000000000 65535 f \n`;
        for (let i = 1; i < size; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
        xref += `trailer << /Size ${size} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${len}\n%%EOF\n`;
        chunks.push(Buffer.from(xref, 'latin1'));
        return Buffer.concat(chunks);
    }
}

function fmtDate(d: any): string {
    if (!d) return '';
    return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

function pctText(v: number): string {
    return `${Number(Number(v).toFixed(2))}%`;
}

/** An amount the fonts can print: the usual format, with the ISO code where the symbol is not in WinAnsi. */
export function pdfMoney(minor: number, currency: string): string {
    const s = formatMoney(minor, currency);
    return encodeWinAnsi(s).includes(0x3f) && !s.includes('?') ? `${currency} ${(Math.abs(minor) / 100).toFixed(2)}` : s;
}

/**
 * The quotation as a PDF. `acceptUrl` adds the "Accept this quotation online"
 * line (the quote is open for the customer's response). `codes` decides the
 * code under each line, as on the quote page (see part-numbers.ts).
 */
export function renderQuotePdf(q: any, cfg: QuoteChannelConfig, acceptUrl?: string | null, extra?: { depositText?: string; codes?: PartNumberDisplay }): Buffer {
    const codes = extra?.codes || partDisplay();
    const p = new PdfWriter();
    const accent = cfg.accentColor || '#1d4ed8';
    const money = (v: number) => pdfMoney(Number(v || 0), String(q.currency || 'GBP'));
    const biz = cfg.businessName || 'Quotation';
    p.footer = [cfg.businessName, String(cfg.addressText || '').replace(/\n/g, ', '), cfg.phone, String(cfg.websiteUrl || '').replace(/^https?:\/\//, ''), cfg.footerNote];
    p.newPage();
    const L = M;
    const R = W - M;

    p.rect(0, 0, W, 74, accent);
    p.text(L, 44, biz, 18, true, '#ffffff');
    p.textRight(R, 44, `Quotation ${q.reference}`, 12, true, '#ffffff');
    p.y = 104;

    const meta: Array<[string, string]> = [
        ['Prepared for', [q.customerName, q.customerCompany].filter(Boolean).join(', ')],
        ['Date', fmtDate(q.sentAt || q.createdAt)],
        ['Valid until', fmtDate(q.validUntil)],
        ['Total', money(q.totalPence)],
    ];
    if (q.preparedByName) meta.push(['Prepared by', q.preparedByName]);
    const colW = (R - L) / meta.length;
    meta.forEach(([k, v], i) => {
        p.text(L + i * colW, p.y, k, 8, false, '#6b7280');
        wrapText(v, colW - 8, 10, true).slice(0, 2).forEach((ln, j) => p.text(L + i * colW, p.y + 14 + j * 12, ln, 10, true, '#111827'));
    });
    p.y += 52;
    // The customer's own references, on a second row under "Prepared for" when the quote has them.
    const refs = referenceRows(q, 'customer');
    if (refs.length) {
        // Wider columns than the row above: a PO number can be long, and nothing may be cut from it.
        const refW = (R - L) / 2;
        let lines = 1;
        refs.forEach((r, i) => {
            p.text(L + i * refW, p.y - 8, r.label, 8, false, '#6b7280');
            const vs = wrapText(r.value, refW - 12, 10, true);
            lines = Math.max(lines, vs.length);
            vs.forEach((ln, j) => p.text(L + i * refW, p.y + 6 + j * 12, ln, 10, true, '#111827'));
        });
        p.y += 32 + lines * 12;
    }

    const cols = { qty: R - 210, unit: R - 140, disc: R - 80, total: R };
    const descW = cols.qty - 40 - L;
    const header = () => {
        p.text(L, p.y, 'ITEM', 7.5, true, '#6b7280');
        p.textRight(cols.qty, p.y, 'QTY', 7.5, true, '#6b7280');
        p.textRight(cols.unit, p.y, isInclusive(q) ? 'UNIT INC. VAT' : 'UNIT', 7.5, true, '#6b7280');
        p.textRight(cols.disc, p.y, 'DISC.', 7.5, true, '#6b7280');
        p.textRight(cols.total, p.y, 'TOTAL', 7.5, true, '#6b7280');
        p.y += 6;
        p.hline(p.y, '#d1d5db', 1.2);
        p.y += 14;
    };
    header();
    for (const l of q.lines || []) {
        const desc = wrapText(String(l.description || ''), descW, 9.5);
        const code = customerLineCode(l, codes);
        const h = desc.length * 12 + (code ? 11 : 0) + 8;
        if (p.y + h > H - 70) { p.newPage(); header(); }
        const top = p.y;
        desc.forEach((d, j) => p.text(L, top + j * 12, d, 9.5));
        if (code) p.text(L, top + desc.length * 12, code, 7.5, false, '#9ca3af');
        p.textRight(cols.qty, top, String(l.quantity), 9.5);
        p.textRight(cols.unit, top, money(l.unitPricePence), 9.5);
        p.textRight(cols.disc, top, Number(l.lineDiscountPercent) > 0 ? pctText(Number(l.lineDiscountPercent)) : '-', 9.5);
        p.textRight(cols.total, top, money(l.totalPence), 9.5);
        p.y = top + h - 4;
        p.hline(p.y - 4, '#f1f5f9', 0.6);
        p.y += 8;
    }

    p.ensure(90);
    p.y += 4;
    // Ex-VAT quotes: Subtotal, Discount, VAT, then Total. VAT-inclusive quotes: Subtotal and Discount
    // inc. VAT, Total, then the VAT the total includes (see totalsRows).
    const all = totalsRows(q);
    const grandAt = all.findIndex(r => r.grand);
    const before = all.slice(0, grandAt);
    const after = all.slice(grandAt + 1);
    for (const r of before) {
        p.text(R - 200, p.y, r.label, 9.5, false, '#374151');
        p.textRight(R, p.y, (r.negative ? '-' : '') + money(r.pence), 9.5);
        p.y += 15;
    }
    p.hline(p.y - 8, '#d1d5db', 1.2, R - 200, R);
    p.y += 6;
    p.text(R - 200, p.y, 'Total', 12, true);
    p.textRight(R, p.y, money(q.totalPence), 12, true);
    p.y += after.length ? 18 : 30;
    for (const r of after) {
        p.text(R - 200, p.y, r.label, 9, false, '#6b7280');
        p.textRight(R, p.y, money(r.pence), 9, false, '#6b7280');
        p.y += 15;
    }
    if (after.length) p.y += 12;

    // The last-chance price, while it is on offer (see expiry-offer.ts offerNotice).
    const offer = offerNotice(q);
    if (offer) {
        p.ensure(24);
        wrapText(`Last-chance price: ${money(offer.nowPence)} (was ${money(offer.wasPence)}) if you accept by ${fmtDate(offer.until)}.`, R - L, 9.5, true)
            .forEach(ln => { p.text(L, p.y, ln, 9.5, true, accent); p.y += 13; });
        p.y += 11;
    }
    if (extra?.depositText) {
        p.ensure(24);
        wrapText(extra.depositText, R - L, 9).forEach(ln => { p.text(L, p.y, ln, 9, true, '#374151'); p.y += 12; });
        p.y += 12;
    }
    for (const [title, body] of [['Notes', String(q.notes || '')], ['Terms', String(q.terms || '')]] as Array<[string, string]>) {
        if (!body.trim()) continue;
        p.ensure(30);
        p.text(L, p.y, title.toUpperCase(), 7.5, true, '#9ca3af');
        p.y += 13;
        for (const ln of wrapText(body, R - L, 9)) {
            p.ensure(12);
            p.text(L, p.y, ln, 9, false, '#4b5563');
            p.y += 12;
        }
        p.y += 12;
    }
    if (acceptUrl) {
        p.ensure(30);
        for (const ln of wrapText(`Accept this quotation online: ${acceptUrl}`, R - L, 8.5)) {
            p.text(L, p.y, ln, 8.5, false, '#374151');
            p.y += 11;
        }
    }
    return p.output();
}
