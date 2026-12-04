// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * One e-mail design for every message Quotations sends: a 600px white card
 * on a light grey background, the store's logo (or name) over a 3px accent
 * bar, a 22px heading, body text, info and warning boxes, buttons, a
 * "Kind regards" sign-off and a small footer strip with the store's own
 * details. Inline styles and tables only (some senders strip <style>), every
 * interpolated value escaped. Each message also gets a plain-text part.
 *
 * Pure functions, no I/O: the service builds an EmailDoc and an EmailBrand
 * and sends the html and text it gets back.
 */

export interface EmailBrand {
    /** shown as the header when there is no logo, and in the sign-off */
    storeName: string;
    /** absolute https URL of the store's logo */
    logoUrl?: string;
    /** accent colour (#rrggbb); anything else falls back to the default */
    accent?: string;
    /** shown under the sign-off when set */
    supportEmail?: string;
    /** the store's own footer text (address, phone, website, legal note), one item per line */
    footerLines?: string[];
}

export interface EmailButton { url: string; label: string }

export type EmailBlock =
    /** A paragraph of plain text: escaped, line breaks kept, bare URLs linked. `textOnly` keeps it out of the HTML. */
    | { type: 'p'; text: string; textOnly?: boolean; label?: string }
    /** A grey info box: a row of label/value columns (`columns`) and/or label/value rows. */
    | { type: 'info'; title?: string; columns?: EmailField[]; rows?: EmailField[] }
    /** An amber warning box. */
    | { type: 'warn'; title?: string; text: string }
    /** A primary (accent) button and an optional secondary (outlined) one. */
    | { type: 'buttons'; primary?: EmailButton; secondary?: EmailButton }
    /** A small uppercase label over a bulleted list. */
    | { type: 'list'; title?: string; items: string[] };

export interface EmailField { label: string; value: string; mono?: boolean }

export interface EmailDoc {
    /** hidden preview line shown by mail clients after the subject */
    preheader?: string;
    heading: string;
    blocks: EmailBlock[];
    /**
     * 'auto' (default): "Kind regards," + the store name, unless the body
     * already ends with a sign-off of its own (merchant templates usually do).
     * 'none': no sign-off (staff notifications). A string: that name instead
     * of the store name.
     */
    signOff?: 'auto' | 'none' | { name: string };
    /** tighter spacing and no sign-off: store and staff notifications */
    compact?: boolean;
}

export const DEFAULT_ACCENT = '#155dfc';
const MONO = "Consolas,Menlo,Monaco,'Courier New',monospace";
const FONT = 'Arial,Helvetica,sans-serif';

export function esc(s: unknown): string {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/** A #rgb / #rrggbb colour, else the default (the value lands in a style attribute). */
export function safeAccent(c: unknown): string {
    const v = String(c ?? '').trim();
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v) ? v : DEFAULT_ACCENT;
}

/** Only absolute http(s) URLs reach an href or src. */
export function safeUrl(u: unknown): string {
    const v = String(u ?? '').trim();
    return /^https?:\/\/[^\s"'<>]+$/i.test(v) ? v : '';
}

/** Escape, keep line breaks, and turn bare http(s) URLs into links. */
function richText(text: string, accent: string): string {
    const parts = String(text ?? '').split(/(https?:\/\/[^\s<>"']+)/g);
    return parts.map((p, i) => {
        if (i % 2 === 1) {
            // Trailing sentence punctuation is not part of the link.
            const m = /^(.*?)([.,;:!?)]*)$/.exec(p)!;
            const url = safeUrl(m[1]);
            return url
                ? `<a href="${esc(url)}" style="color:${accent};text-decoration:underline;word-break:break-all">${esc(m[1])}</a>${esc(m[2])}`
                : esc(p);
        }
        return esc(p);
    }).join('').replace(/\r?\n/g, '<br>');
}

/** A paragraph whose first line is a closing such as "Kind regards," or "Many thanks". */
const SIGN_OFF_LINE = /^(?:(?:kind|best|warm|warmest|with kind)\s+)?(?:regards|wishes)[,.!]?$|^(?:many\s+)?thanks(?:\s+again)?[,.!]?$|^thank\s+you[,.!]?$|^cheers[,.!]?$|^best[,.!]?$|^all the best[,.!]?$|^yours(?:\s+(?:sincerely|faithfully|truly))?[,.!]?$|^(?:sincerely|faithfully)[,.!]?$/i;

export function isSignOff(text: string): boolean {
    return SIGN_OFF_LINE.test(String(text ?? '').trim().split(/\r?\n/)[0].trim());
}

/** True when one of the last two text paragraphs is a sign-off. */
export function hasOwnSignOff(blocks: EmailBlock[]): boolean {
    const ps = blocks.filter((b): b is Extract<EmailBlock, { type: 'p' }> => b.type === 'p').slice(-2);
    return ps.some(p => isSignOff(p.text));
}

/** Split a plain-text template body into paragraph blocks (blank line = new paragraph). */
export function paragraphs(body: string, opts: { textOnlyIf?: (p: string) => boolean } = {}): EmailBlock[] {
    return String(body ?? '').replace(/\r\n?/g, '\n').split(/\n\s*\n/)
        .map(p => p.trim()).filter(Boolean)
        .map(p => ({ type: 'p' as const, text: p, textOnly: opts.textOnlyIf?.(p) || undefined }));
}

function fieldValue(f: EmailField, big = false): string {
    const style = `font-size:${big ? 16 : 14}px;color:#111827;font-weight:bold;${f.mono ? `font-family:${MONO};` : ''}`;
    return `<span style="${style}">${esc(f.value)}</span>`;
}

const LABEL = `font-size:12px;line-height:16px;color:#6b7280;text-transform:uppercase;letter-spacing:1px;font-weight:bold;font-family:${FONT}`;

function blockHtml(b: EmailBlock, accent: string, compact: boolean): string {
    const gap = compact ? 12 : 16;
    switch (b.type) {
        case 'p':
            if (b.textOnly) return '';
            return `<tr><td style="padding:0 0 ${gap - 2}px 0;font-family:${FONT};font-size:14px;line-height:22px;color:#374151">` +
                (b.label ? `<div style="${LABEL};padding-bottom:4px">${esc(b.label)}</div>` : '') + `${richText(b.text, accent)}</td></tr>`;
        case 'info': {
            const cols = (b.columns || []).filter(f => f.value !== '');
            const rows = (b.rows || []).filter(f => f.value !== '');
            if (!cols.length && !rows.length) return '';
            const inner: string[] = [];
            if (b.title) inner.push(`<div style="${LABEL};padding-bottom:6px">${esc(b.title)}</div>`);
            if (cols.length) {
                inner.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse"><tr>` +
                    cols.map((f, i) => `<td${i === cols.length - 1 && cols.length > 1 ? ' align="right"' : ''} style="${LABEL};padding:0 0 4px 0">${esc(f.label)}</td>`).join('') +
                    `</tr><tr>` +
                    cols.map((f, i) => `<td${i === cols.length - 1 && cols.length > 1 ? ' align="right"' : ''} style="font-family:${FONT};vertical-align:top">${fieldValue(f, i === cols.length - 1 && cols.length > 1)}</td>`).join('') +
                    `</tr></table>`);
            }
            if (rows.length) {
                inner.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse${cols.length ? ';margin-top:10px;border-top:1px solid #e5e7eb' : ''}">` +
                    rows.map(f => `<tr><td style="padding:4px 12px 4px 0;font-family:${FONT};font-size:14px;line-height:20px;color:#6b7280;vertical-align:top;white-space:nowrap">${esc(f.label)}</td>` +
                        `<td align="right" style="padding:4px 0;font-family:${f.mono ? MONO : FONT};font-size:14px;line-height:20px;color:#111827;font-weight:bold;vertical-align:top">${esc(f.value).replace(/\r?\n/g, '<br>')}</td></tr>`).join('') +
                    `</table>`);
            }
            return `<tr><td style="padding:0 0 ${gap}px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate">` +
                `<tr><td style="padding:14px 16px;background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:8px">${inner.join('')}</td></tr></table></td></tr>`;
        }
        case 'warn':
            return `<tr><td style="padding:0 0 ${gap}px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate">` +
                `<tr><td style="padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;font-family:${FONT}">` +
                (b.title ? `<div style="font-size:15px;font-weight:bold;color:#92400e;padding-bottom:4px">${esc(b.title)}</div>` : '') +
                `<div style="font-size:13px;line-height:20px;color:#78350f">${richText(b.text, '#92400e')}</div></td></tr></table></td></tr>`;
        case 'buttons': {
            const p = b.primary && safeUrl(b.primary.url) ? b.primary : null;
            const s = b.secondary && safeUrl(b.secondary.url) ? b.secondary : null;
            if (!p && !s) return '';
            const cell = (btn: EmailButton, primary: boolean) =>
                `<td style="border-radius:8px;background-color:${primary ? accent : '#ffffff'};border:2px solid ${accent}">` +
                `<a href="${esc(safeUrl(btn.url))}" style="display:inline-block;padding:${primary ? '12px 24px' : '12px 20px'};font-family:${FONT};font-size:15px;line-height:20px;font-weight:bold;color:${primary ? '#ffffff' : accent};text-decoration:none;border-radius:8px">${esc(btn.label)}</a></td>`;
            const cells = [p ? cell(p, true) : '', p && s ? '<td style="width:10px;font-size:0;line-height:0">&nbsp;</td>' : '', s ? cell(s, !p) : ''].join('');
            return `<tr><td style="padding:${compact ? 2 : 6}px 0 ${gap + 4}px 0"><table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate"><tr>${cells}</tr></table></td></tr>`;
        }
        case 'list': {
            const items = b.items.filter(Boolean);
            if (!items.length) return '';
            return `<tr><td style="padding:0 0 ${gap}px 0;font-family:${FONT}">` +
                (b.title ? `<div style="${LABEL};padding-bottom:6px">${esc(b.title)}</div>` : '') +
                items.map(i => `<div style="font-size:14px;line-height:22px;color:#374151;padding:0 0 4px 0">&bull;&nbsp;${richText(i, accent)}</div>`).join('') +
                `</td></tr>`;
        }
    }
    return '';
}

/** The HTML part. */
export function renderEmailHtml(doc: EmailDoc, brand: EmailBrand): string {
    const accent = safeAccent(brand.accent);
    const compact = !!doc.compact;
    const pad = compact ? '20px 24px' : '28px 28px';
    const storeName = String(brand.storeName || '').trim();
    const logo = safeUrl(brand.logoUrl);
    const header = logo
        ? `<img src="${esc(logo)}" alt="${esc(storeName)}" width="140" style="display:block;width:140px;max-width:100%;height:auto;border:0;outline:none;text-decoration:none">`
        : `<span style="font-family:${FONT};font-size:18px;line-height:24px;font-weight:bold;color:#111827">${esc(storeName)}</span>`;
    const blocks = doc.blocks.map(b => blockHtml(b, accent, compact)).join('');
    const mode = doc.signOff ?? (compact ? 'none' : 'auto');
    const support = brand.supportEmail && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(brand.supportEmail) ? brand.supportEmail : '';
    let sign = '';
    if (mode !== 'none') {
        const name = typeof mode === 'object' ? mode.name : storeName;
        const own = mode === 'auto' && hasOwnSignOff(doc.blocks);
        const lines: string[] = [];
        if (!own) {
            lines.push(`<div style="padding:0 0 4px 0">Kind regards,</div>`);
            if (name) lines.push(`<div style="font-weight:bold;color:#111827">${esc(name)}</div>`);
        }
        if (support) lines.push(`<div><a href="mailto:${esc(support)}" style="color:${accent};text-decoration:none">${esc(support)}</a></div>`);
        if (lines.length) sign = `<tr><td style="padding:${own ? 0 : 6}px 0 0 0;font-family:${FONT};font-size:14px;line-height:22px;color:#374151">${lines.join('')}</td></tr>`;
    }
    const footerLines = (brand.footerLines || []).map(l => String(l || '').trim()).filter(Boolean);
    const footer = footerLines.length
        ? `<tr><td style="padding:14px 28px;background-color:#f9fafb;border-top:1px solid #e5e7eb;border-radius:0 0 10px 10px;font-family:${FONT};font-size:11px;line-height:16px;color:#6b7280">${footerLines.map(l => richText(l, '#374151')).join('<br>')}</td></tr>`
        : '';
    const preheader = doc.preheader
        ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#f3f4f6;opacity:0">${esc(doc.preheader)}</div>`
        : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="x-apple-disable-message-reformatting"><title>${esc(doc.heading)}</title></head>` +
        `<body style="margin:0;padding:0;background-color:#f3f4f6;font-family:${FONT}">${preheader}` +
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f3f4f6;border-collapse:collapse"><tr><td align="center" style="padding:24px 12px">` +
        `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:10px;border-collapse:separate">` +
        `<tr><td style="padding:${compact ? '16px 24px' : '22px 28px'};border-bottom:3px solid ${accent}">${header}</td></tr>` +
        `<tr><td style="padding:${pad}"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">` +
        `<tr><td style="padding:0 0 ${compact ? 10 : 12}px 0;font-family:${FONT};font-size:${compact ? 18 : 22}px;line-height:${compact ? 24 : 28}px;font-weight:bold;color:#111827">${esc(doc.heading)}</td></tr>` +
        blocks + sign +
        `</table></td></tr>` + footer +
        `</table></td></tr></table></body></html>`;
}

/** The plain-text part: the same content, readable without HTML. */
export function renderEmailText(doc: EmailDoc, brand: EmailBrand): string {
    const out: string[] = [];
    const texts = doc.blocks.filter(b => b.type === 'p').map(b => (b as any).text as string).join('\n');
    out.push(doc.heading, '');
    for (const b of doc.blocks) {
        switch (b.type) {
            case 'p': if (b.label) out.push(b.label.toUpperCase()); out.push(b.text, ''); break;
            case 'info': {
                const fields = [...(b.columns || []), ...(b.rows || [])].filter(f => f.value !== '');
                if (!fields.length) break;
                if (b.title) out.push(b.title.toUpperCase());
                for (const f of fields) out.push(`${f.label}: ${f.value.replace(/\r?\n/g, '\n  ')}`);
                out.push('');
                break;
            }
            case 'warn': out.push(b.title ? `${b.title}: ${b.text}` : b.text, ''); break;
            case 'buttons':
                for (const btn of [b.primary, b.secondary]) {
                    const url = btn && safeUrl(btn.url);
                    // A link the body already prints is not repeated.
                    if (btn && url && !texts.includes(url)) out.push(`${btn.label}: ${url}`);
                }
                if (out[out.length - 1] !== '') out.push('');
                break;
            case 'list':
                if (!b.items.length) break;
                if (b.title) out.push(b.title.toUpperCase());
                for (const i of b.items) out.push(`- ${i}`);
                out.push('');
                break;
        }
    }
    const mode = doc.signOff ?? (doc.compact ? 'none' : 'auto');
    if (mode !== 'none') {
        const name = typeof mode === 'object' ? mode.name : String(brand.storeName || '').trim();
        if (!(mode === 'auto' && hasOwnSignOff(doc.blocks))) { out.push('Kind regards,'); if (name) out.push(name); }
        if (brand.supportEmail) out.push(brand.supportEmail);
        out.push('');
    }
    const footer = (brand.footerLines || []).map(l => String(l || '').trim()).filter(Boolean);
    if (footer.length) out.push('--', ...footer);
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

export function renderEmail(doc: EmailDoc, brand: EmailBrand): { html: string; text: string } {
    return { html: renderEmailHtml(doc, brand), text: renderEmailText(doc, brand) };
}
