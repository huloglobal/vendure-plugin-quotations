// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * The e-mails Quotations sends, as EmailDocs for email-layout.ts. Pure: the
 * service passes in the quote, the channel settings and the rendered
 * template text, and sends the html/text it gets back.
 */
import { offerPercentText } from './expiry-offer';
import { formatMoney } from './pricing';
import { referenceRows } from './references';
import { QuoteChannelConfig } from './types';
import { EmailBlock, EmailBrand, EmailButton, EmailDoc, EmailField, hasOwnSignOff, paragraphs, renderEmail, isSignOff } from './email-layout';

export function fmtLongDate(d: any): string {
    if (!d) return '';
    const dt = new Date(d);
    return isNaN(dt.getTime()) ? '' : dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** The store's look and details, from the channel's Quotations settings. */
export function brandOf(cfg: Partial<QuoteChannelConfig>): EmailBrand {
    const address = String(cfg.addressText || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).join(', ');
    const contact = [String(cfg.phone || '').trim(), String(cfg.websiteUrl || '').trim()].filter(Boolean).join(' · ');
    return {
        storeName: String(cfg.businessName || '').trim(),
        logoUrl: cfg.logoUrl || '',
        accent: cfg.accentColor || '',
        supportEmail: String(cfg.replyTo || '').split(',')[0].trim(),
        footerLines: [cfg.businessName ? String(cfg.businessName) : '', address, contact, String(cfg.footerNote || '')].filter(Boolean),
    };
}

export type CustomerKind = 'quote' | 'chaser' | 'expiry' | 'expiry-offer' | 'followup' | 'pay-deposit' | 'pay-balance' | 'pay-full' | 'custom';

export interface CustomerMailInput {
    q: any;
    cfg: QuoteChannelConfig;
    kind: CustomerKind;
    /** the body template, already rendered (placeholders filled) */
    body: string;
    quoteUrl: string;
    test?: boolean;
    /** a pay link (pay-* kinds) */
    button?: EmailButton;
    /** what the pay link pays now */
    amountDue?: string;
    /** the last-chance price ('expiry-offer'): the percentage taken off and the total it replaces (`q` has the new one) */
    offer?: { percent: number; wasPence: number };
}

function headingFor(i: CustomerMailInput): string {
    const ref = String(i.q.reference || '');
    switch (i.kind) {
        case 'chaser': return `Your quotation ${ref} is waiting for you`;
        case 'expiry': return i.q.validUntil ? `Your quotation ${ref} expires on ${fmtLongDate(i.q.validUntil)}` : `Your quotation ${ref} expires soon`;
        case 'expiry-offer': return `Your quotation ${ref}: ${offerPercentText(i.offer?.percent)} off`
            + (i.q.validUntil ? ` if you accept by ${fmtLongDate(i.q.validUntil)}` : ' if you accept it soon');
        case 'pay-deposit': return 'Pay your deposit';
        case 'pay-balance': return 'Pay the balance';
        case 'pay-full': return `Pay for quotation ${ref}`;
        default: return `Your quotation ${ref}`;
    }
}

/**
 * A customer e-mail about a quote: the merchant's template text, with the
 * quote's summary box and button placed where the template had the link
 * (else before its sign-off, else at the end).
 */
export function customerQuoteMail(i: CustomerMailInput): { html: string; text: string } {
    const { q } = i;
    const money = formatMoney(Number(q.totalPence || 0), q.currency || 'GBP');
    const isPay = i.kind.startsWith('pay-');
    const primary: EmailButton = isPay && i.button
        ? i.button
        : { url: i.quoteUrl, label: i.kind === 'expiry' || i.kind === 'expiry-offer' ? 'Review and accept your quotation' : 'View and respond to your quotation' };
    const was = i.kind === 'expiry-offer' && i.offer && Number(i.offer.wasPence) > Number(q.totalPence || 0)
        ? formatMoney(Number(i.offer.wasPence), q.currency || 'GBP') : '';
    const secondary: EmailButton | undefined = isPay ? { url: i.quoteUrl, label: 'View your quotation' } : undefined;
    const summary: EmailBlock = {
        type: 'info',
        columns: [
            { label: 'Quotation', value: String(q.reference || ''), mono: true },
            { label: 'Valid until', value: isPay ? '' : fmtLongDate(q.validUntil) },
            { label: 'Total', value: money },
        ],
        rows: [
            ...(isPay && i.amountDue ? [{ label: i.kind === 'pay-deposit' ? 'Deposit due now' : i.kind === 'pay-balance' ? 'Balance due now' : 'Due now', value: i.amountDue }] : []),
            // The last-chance price: the total above is the reduced one; this is what it was.
            ...(was ? [{ label: 'Was', value: was }] : []),
            // The customer's own references, when the quote has them (escaped like every value in the layout).
            ...referenceRows(q, 'customer'),
        ],
    };
    const cta: EmailBlock = { type: 'buttons', primary, secondary };
    // The paragraph that is only the link becomes the button (the plain text keeps the link).
    const linkOnly = (p: string) => p === i.quoteUrl || (!!i.button && p === i.button.url);
    const body = paragraphs(i.body, { textOnlyIf: linkOnly });
    let at = body.findIndex(b => b.type === 'p' && b.textOnly);
    if (at >= 0) at += 1;
    else if (hasOwnSignOff(body)) {
        // Before the sign-off paragraph (one of the last two).
        const ps = body.map((b, n) => ({ b, n })).filter(x => x.b.type === 'p');
        const sign = ps.slice(-2).reverse().find(x => isSignOff((x.b as any).text));
        at = sign ? sign.n : body.length;
    } else at = body.length;
    const blocks: EmailBlock[] = [];
    if (i.test) blocks.push({ type: 'warn', title: 'Test send', text: 'This is a test copy of the e-mail your customer receives. The links are live, so do not accept or pay through them.' });
    blocks.push(...body.slice(0, at), summary, cta, ...body.slice(at));
    const doc: EmailDoc = {
        heading: headingFor(i),
        preheader: isPay && i.amountDue
            ? `${i.amountDue} due for quotation ${q.reference}.`
            : was
                ? `Quotation ${q.reference} for ${money} instead of ${was}${q.validUntil ? ` if you accept by ${fmtLongDate(q.validUntil)}` : ''}.`
                : `Quotation ${q.reference} for ${money}${q.validUntil ? `, valid until ${fmtLongDate(q.validUntil)}` : ''}.`,
        blocks,
    };
    return renderEmail(doc, brandOf(i.cfg));
}

/** The acknowledgement a customer gets when their quote request lands. */
export function requestAckMail(q: any, cfg: QuoteChannelConfig, body: string): { html: string; text: string } {
    const blocks: EmailBlock[] = paragraphs(body);
    const box: EmailBlock = { type: 'info', columns: [{ label: 'Your reference', value: String(q.reference || ''), mono: true }] };
    // After the greeting/first paragraph, so the reference stands out.
    blocks.splice(Math.min(1, blocks.length), 0, box);
    return renderEmail({ heading: 'We have received your quote request', preheader: `Your reference is ${q.reference}.`, blocks }, brandOf(cfg));
}

/** A compact note to the store or a member of staff. */
export function staffMail(cfg: Partial<QuoteChannelConfig> | null, opts: {
    heading: string; intro?: string; rows?: EmailField[]; list?: { title?: string; items: string[] };
    note?: { title?: string; text: string }; warn?: { title?: string; text: string }; button?: EmailButton; outro?: string;
}): { html: string; text: string } {
    const blocks: EmailBlock[] = [];
    if (opts.intro) blocks.push({ type: 'p', text: opts.intro });
    if (opts.warn) blocks.push({ type: 'warn', ...opts.warn });
    if (opts.rows?.length) blocks.push({ type: 'info', rows: opts.rows });
    if (opts.list?.items.length) blocks.push({ type: 'list', title: opts.list.title, items: opts.list.items });
    if (opts.note?.text) blocks.push({ type: 'p', label: opts.note.title, text: opts.note.text });
    if (opts.outro) blocks.push({ type: 'p', text: opts.outro });
    if (opts.button) blocks.push({ type: 'buttons', primary: opts.button });
    const brand = brandOf(cfg || {});
    // Staff notes carry no store footer; the header still shows whose store it is.
    return renderEmail({ heading: opts.heading, blocks, compact: true }, { ...brand, footerLines: [], supportEmail: '' });
}
