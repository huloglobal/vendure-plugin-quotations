// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { renderEmail, safeAccent, safeUrl, hasOwnSignOff, paragraphs } from '../src/email-layout';
import { brandOf, customerQuoteMail, requestAckMail, staffMail } from '../src/emails';
import { DEFAULT_CONFIG } from '../src/types';

const cfg: any = {
    ...DEFAULT_CONFIG, channelId: 1, businessName: 'Acme & Sons', replyTo: 'sales@acme.test', accentColor: '#0f766e',
    logoUrl: '', addressText: '1 High Street\nLondon', phone: '020 7946 0000', websiteUrl: 'https://acme.test', footerNote: 'Registered in England 123',
};
const q: any = {
    id: 7, reference: 'Q-0042', token: 'tok', customerName: 'Ada <script>', customerEmail: 'ada@example.org',
    totalPence: 123456, currency: 'GBP', validUntil: '2026-12-01T12:00:00Z',
};
const url = 'https://shop.example.test/quotations/quote/tok';
const body = `Hi Ada,\n\nYour quotation Q-0042 is ready:\n\n${url}\n\nKind regards,\nAcme`;

describe('shared e-mail layout', () => {
    it('renders the shared card: 600px, #f3f4f6 background, accent bar, inline styles only, no <style>', () => {
        const { html } = customerQuoteMail({ q, cfg, kind: 'quote', body, quoteUrl: url });
        expect(html).toContain('max-width:600px');
        expect(html).toContain('background-color:#f3f4f6');
        expect(html).toContain('border-bottom:3px solid #0f766e');
        expect(html).toContain('border:1px solid #e5e7eb;border-radius:10px');
        expect(html).toContain('font-size:22px');
        expect(html).not.toMatch(/<style/i);
        expect(html).not.toMatch(/HULO|ELITE/);
    });

    it('escapes every interpolated value', () => {
        const { html, text } = customerQuoteMail({ q, cfg, kind: 'quote', body: 'Hi <b>Ada</b> & co', quoteUrl: url });
        expect(html).toContain('Hi &lt;b&gt;Ada&lt;/b&gt; &amp; co');
        expect(html).toContain('Acme &amp; Sons');
        expect(html).not.toContain('<b>Ada</b>');
        expect(text).toContain('Hi <b>Ada</b> & co');
    });

    it('turns the link-only paragraph into the button and keeps the link in the plain text', () => {
        const { html, text } = customerQuoteMail({ q, cfg, kind: 'quote', body, quoteUrl: url });
        expect(html).toContain('View and respond to your quotation');
        expect(html.indexOf('View and respond')).toBeLessThan(html.indexOf('Kind regards'));
        expect(text).toContain(url);
        // The link appears once in the text (the body has it, the button is not repeated).
        expect(text.split(url).length - 1).toBe(1);
        expect(text).toContain('Quotation: Q-0042');
        expect(text).toContain('Total: £1234.56');
    });

    it('does not add a second sign-off when the template has one, and adds one when it has not', () => {
        const own = customerQuoteMail({ q, cfg, kind: 'quote', body, quoteUrl: url });
        expect(own.text.match(/Kind regards/g)).toHaveLength(1);
        expect(own.text).toContain('sales@acme.test');
        const none = customerQuoteMail({ q, cfg, kind: 'quote', body: 'Hi Ada,\n\nHere it is.', quoteUrl: url });
        expect(none.text).toMatch(/Kind regards,\nAcme & Sons\nsales@acme.test/);
        expect(none.html).toContain('Kind regards,');
        expect(none.html).toContain('mailto:sales@acme.test');
    });

    it('puts the store details in the footer strip', () => {
        const { html, text } = customerQuoteMail({ q, cfg, kind: 'quote', body, quoteUrl: url });
        expect(html).toContain('font-size:11px');
        expect(html).toContain('1 High Street, London');
        expect(html).toContain('Registered in England 123');
        expect(text).toContain('020 7946 0000 · https://acme.test');
    });

    it('pay-link e-mails carry the pay link in the plain text too (it had only "the button below")', () => {
        const pay = 'https://pay.example.test/abc';
        const { html, text } = customerQuoteMail({
            q, cfg, kind: 'pay-deposit', body: 'Hi Ada,\n\nPlease pay the deposit with the button below.\n\nKind regards,\nSam',
            quoteUrl: url, button: { url: pay, label: 'Pay £300.00' }, amountDue: '£300.00',
        });
        expect(html).toContain(`href="${pay}"`);
        expect(html).toContain('View your quotation');
        expect(html).toContain('Deposit due now');
        expect(text).toContain(`Pay £300.00: ${pay}`);
        expect(text).toContain(`View your quotation: ${url}`);
    });

    it('places the button before the sign-off, not before a "Thank you for…" paragraph', () => {
        const pay = 'https://pay.example.test/abc';
        const { html } = customerQuoteMail({
            q, cfg, kind: 'pay-full', body: 'Hi Ada,\n\nThank you for accepting quotation Q-0042. You can pay online.\n\nBest regards,\nSam',
            quoteUrl: url, button: { url: pay, label: 'Pay now' }, amountDue: '£1.00',
        });
        expect(html.indexOf('You can pay online')).toBeLessThan(html.indexOf('Pay now'));
        expect(html.indexOf('Pay now')).toBeLessThan(html.indexOf('Best regards'));
    });

    it('marks a test send in a warning box', () => {
        const { html } = customerQuoteMail({ q, cfg, kind: 'quote', body, quoteUrl: url, test: true });
        expect(html).toContain('background-color:#fffbeb');
        expect(html).toContain('Test send');
    });

    it('expiry reminders name the date in the heading', () => {
        const { html } = customerQuoteMail({ q, cfg, kind: 'expiry', body, quoteUrl: url });
        expect(html).toContain('Your quotation Q-0042 expires on 1 December 2026');
    });

    it('request acknowledgement shows the reference in monospace and has a plain-text part', () => {
        const m = requestAckMail(q, cfg, 'Hi there,\n\nThanks for your request.\n\nKind regards,\nAcme');
        expect(m.html).toMatch(/font-family:Consolas[^"]*">Q-0042/);
        expect(m.text).toContain('Your reference: Q-0042');
    });

    it('staff notes are compact, unsigned and have no store footer', () => {
        const m = staffMail(cfg, { heading: 'Quote Q-0042 accepted', rows: [{ label: 'Total', value: '£1.00' }], button: { url: 'https://shop.example.test/admin', label: 'Open the quote' } });
        expect(m.html).toContain('font-size:18px');
        expect(m.html).not.toContain('Kind regards');
        expect(m.html).not.toContain('Registered in England');
        expect(m.text).toContain('Open the quote: https://shop.example.test/admin');
    });

    it('accepts only safe colours and http(s) URLs', () => {
        expect(safeAccent('#abc')).toBe('#abc');
        expect(safeAccent('red;background:url(x)')).toBe('#155dfc');
        expect(safeUrl('javascript:alert(1)')).toBe('');
        const m = staffMail({ ...cfg, accentColor: 'x"onload=1' }, { heading: 'H', button: { url: 'javascript:alert(1)', label: 'x' } });
        expect(m.html).not.toContain('javascript:');
        expect(m.html).not.toContain('onload');
    });

    it('a logo replaces the store name in the header, with an explicit width', () => {
        const { html } = renderEmail({ heading: 'H', blocks: [] }, { ...brandOf(cfg), logoUrl: 'https://cdn.acme.test/logo.png' });
        expect(html).toMatch(/<img src="https:\/\/cdn\.acme\.test\/logo\.png"[^>]*width="140"/);
    });

    it('sign-off detection and paragraph splitting', () => {
        expect(hasOwnSignOff(paragraphs('Hi\n\nBest regards,\nSam'))).toBe(true);
        expect(hasOwnSignOff(paragraphs('Hi\n\nMany thanks,\nSam'))).toBe(true);
        expect(hasOwnSignOff(paragraphs('Hi\n\nThank you for accepting. Please pay.\n\nSee you'))).toBe(false);
        expect(hasOwnSignOff(paragraphs('Hi\n\nSee you'))).toBe(false);
        expect(paragraphs('a\r\n\r\nb\n \nc')).toHaveLength(3);
    });
});

import { HitLimiter } from '../src/rate-limit';
describe('public route limiter', () => {
    it('allows the limit per client and bucket in a sliding minute, then refuses', () => {
        const l = new HitLimiter();
        const t = 1_000_000;
        for (let i = 0; i < 3; i++) expect(l.allow('respond', '1.2.3.4', 3, t + i)).toBe(true);
        expect(l.allow('respond', '1.2.3.4', 3, t + 10)).toBe(false);
        expect(l.allow('respond', '5.6.7.8', 3, t + 10)).toBe(true);
        expect(l.allow('page', '1.2.3.4', 3, t + 10)).toBe(true);
        expect(l.allow('respond', '1.2.3.4', 3, t + 60_001)).toBe(true);
    });
});
