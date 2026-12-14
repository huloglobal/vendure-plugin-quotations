// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import * as zlib from 'zlib';

import {
    cleanPoNumber, cleanVatNumber, describeReferenceChange, orderReferenceFields, orNull, referenceRows, referencesNote,
    PO_NUMBER_MAX, VAT_NUMBER_MAX,
} from '../src/references';
import { renderQuotePage } from '../src/templates';
import { customerQuoteMail, staffMail } from '../src/emails';
import { renderQuotePdf } from '../src/pdf';
import { eventQuote } from '../src/events';
import { webhookPayload, webhookSummary } from '../src/webhooks';
import { QuotationProService } from '../src/pro.service';
import { quoteVersion } from '../src/quote-version';
import { DEFAULT_CONFIG } from '../src/types';

const cfg: any = { ...DEFAULT_CONFIG, channelId: 1, businessName: 'Acme & Sons' };
const quote = (over: any = {}) => ({
    id: 8, channelId: 1, reference: 'Q-2026-0006', status: 'viewed', currency: 'GBP', token: 'a'.repeat(48),
    customerName: 'Philip Weems', customerCompany: 'Accountancy Payroll & Taxation Limited', customerEmail: 'phil@example.org',
    discountType: 'none', discountValue: 0, vatRate: 20, pricesIncludeTax: 0,
    lines: [{ productVariantId: 3, sku: 'SKU-1', description: 'Widget', quantity: 1, unitPricePence: 10000, lineDiscountPercent: 0, totalPence: 10000 }],
    subTotalPence: 10000, discountPence: 0, vatPence: 2000, totalPence: 12000,
    createdAt: '2026-12-11T10:00:00Z', validUntil: '2099-12-31T23:59:59Z',
    ...over,
});
const inflate = (pdf: Buffer) => zlib.inflateSync(Buffer.from(/stream\n([\s\S]*?)\nendstream/.exec(pdf.toString('latin1'))![1], 'latin1')).toString('latin1');

describe('cleaning the PO and VAT numbers', () => {
    it('PO: trims, folds control characters and line breaks to single spaces, removes tags and invisible characters', () => {
        expect(cleanPoNumber('  1562/2026  ')).toBe('1562/2026');
        expect(cleanPoNumber('PO\r\n 77\t\u0000A')).toBe('PO 77 A');
        expect(cleanPoNumber('<script>alert(1)</script>PO-9')).toBe('alert(1)PO-9');
        expect(cleanPoNumber('<img src=x onerror=alert(1)>PO-1')).toBe('PO-1');
        expect(cleanPoNumber('PO <b>bold</b> 3')).toBe('PO bold 3');
        expect(cleanPoNumber('half <tag')).toBe('half tag');
        expect(cleanPoNumber('a > b')).toBe('a b');
        expect(cleanPoNumber('PO‮​-12﻿')).toBe('PO-12');
        expect(cleanPoNumber('Ref "A" & B')).toBe('Ref "A" & B');
    });

    it('PO: caps the length in characters (never splits an emoji), and ignores non-text input', () => {
        expect(cleanPoNumber('x'.repeat(500))).toBe('x'.repeat(PO_NUMBER_MAX));
        expect(Array.from(cleanPoNumber('😀'.repeat(100)))).toHaveLength(PO_NUMBER_MAX);
        expect(cleanPoNumber(undefined)).toBe('');
        expect(cleanPoNumber(null)).toBe('');
        expect(cleanPoNumber({ toString: () => 'x' })).toBe('');
        expect(cleanPoNumber(['PO-1'])).toBe('');
        expect(cleanPoNumber(12345)).toBe('12345');
        expect(cleanPoNumber('   ')).toBe('');
    });

    it('VAT: letters, digits, spaces and hyphens only, upper case, capped', () => {
        expect(cleanVatNumber('gb 482 9301 62')).toBe('GB 482 9301 62');
        expect(cleanVatNumber('GB.482/9301,62')).toBe('GB482930162');
        expect(cleanVatNumber('DE–123 456 789')).toBe('DE-123 456 789');
        expect(cleanVatNumber('<b>IE</b>1234567T')).toBe('IE1234567T');
        expect(cleanVatNumber('"><script>x</script>')).toBe('X');
        expect(cleanVatNumber('  - GB 1 -  ')).toBe('GB 1');
        expect(cleanVatNumber('GB\n123\t456')).toBe('GB 123 456');
        expect(cleanVatNumber('ÉS123')).toBe('S123');
        expect(cleanVatNumber('1'.repeat(80))).toBe('1'.repeat(VAT_NUMBER_MAX));
        expect(cleanVatNumber('')).toBe('');
        expect(orNull('')).toBeNull();
        expect(orNull('GB1')).toBe('GB1');
    });
});

describe('describing and showing the references', () => {
    it('rows in the customer\'s words or the store\'s, empty ones left out', () => {
        expect(referenceRows({ poNumber: '1562/2026', customerVatNumber: 'GB1' }, 'customer'))
            .toEqual([{ label: 'Your PO number', value: '1562/2026' }, { label: 'VAT number', value: 'GB1' }]);
        expect(referenceRows({ poNumber: '1562/2026', customerVatNumber: null }, 'store')).toEqual([{ label: 'PO number', value: '1562/2026' }]);
        expect(referenceRows({}, 'customer')).toEqual([]);
        expect(referenceRows(null, 'customer')).toEqual([]);
    });

    it('trail text names what changed', () => {
        expect(describeReferenceChange({ poNumber: null }, { poNumber: '1562/2026', customerVatNumber: '' })).toBe('PO number 1562/2026');
        expect(describeReferenceChange({ poNumber: 'A', customerVatNumber: 'GB1' }, { poNumber: 'A', customerVatNumber: '' })).toBe('VAT number removed');
        expect(describeReferenceChange({ poNumber: 'A' }, { poNumber: 'A' })).toBe('');
    });

    it('the references are not part of the acceptance fingerprint (the customer types them on the accept form)', () => {
        expect(quoteVersion(quote({ poNumber: 'P-1', customerVatNumber: 'GB1' }))).toBe(quoteVersion(quote()));
    });
});

describe('carrying the references onto an order', () => {
    it('uses the host custom fields only when it defines them (string Order.poNumber, string Address.vat)', () => {
        expect(orderReferenceFields(undefined)).toEqual({ poNumber: false, vat: false });
        expect(orderReferenceFields({ Order: [], Address: [] })).toEqual({ poNumber: false, vat: false });
        expect(orderReferenceFields({
            Order: [{ name: 'poNumber', type: 'string' }], Address: [{ name: 'vat', type: 'string' }, { name: 'purchaseOrder', type: 'string' }],
        })).toEqual({ poNumber: true, vat: true });
        expect(orderReferenceFields({ Order: [{ name: 'poNumber', type: 'int' }], Address: [{ name: 'vat', type: 'string', list: true }] }))
            .toEqual({ poNumber: false, vat: false });
        expect(orderReferenceFields({ Order: [{ name: 'ponumber', type: 'string' }], Customer: [{ name: 'vat', type: 'string' }] }))
            .toEqual({ poNumber: false, vat: false });
        expect(orderReferenceFields({ Order: [{ name: 'poNumber', type: 'text' }] })).toEqual({ poNumber: true, vat: false });
    });

    it('the order note records both, and says where else they went', () => {
        expect(referencesNote({ reference: 'Q-1', poNumber: '1562/2026', customerVatNumber: 'GB1' }))
            .toBe('From quotation Q-1: customer PO number 1562/2026; customer VAT number GB1.');
        expect(referencesNote({ reference: 'Q-1', poNumber: '1562/2026' }, { poNumber: true, vat: true }))
            .toBe('From quotation Q-1: customer PO number 1562/2026 (also in the order\'s PO number field).');
        expect(referencesNote({ reference: 'Q-1' })).toBe('');
    });
});

describe('SEC: the references (and the company) are escaped everywhere they are shown', () => {
    // Values that never passed the cleaner (an older row, a direct SQL edit) must still be harmless.
    const evil = quote({ poNumber: '"><script>alert(1)</script>', customerVatNumber: 'GB<img src=x onerror=alert(2)>', customerCompany: 'A & B <i>Ltd</i>' });

    it('customer page: shown as text, the accept form prefilled with escaped values', () => {
        const html = renderQuotePage(evil, cfg);
        expect(html).not.toContain('<script>alert(1)</script>');
        expect(html).not.toContain('<img src=x');
        expect(html).not.toContain('<i>Ltd</i>');
        expect(html).toContain('Your PO number<strong>&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</strong>');
        expect(html).toContain('VAT number<strong>GB&lt;img src=x onerror=alert(2)&gt;</strong>');
        expect(html).toContain('A &amp; B &lt;i&gt;Ltd&lt;/i&gt;');
        expect(html).toContain('name="poNumber" maxlength="64" autocomplete="off" value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
        expect(html).toContain('name="vatNumber" maxlength="32" autocomplete="off" value="GB&lt;img src=x onerror=alert(2)&gt;"');
    });

    it('customer page: the inputs are labelled optional and empty when the quote has none; no reference rows then', () => {
        const html = renderQuotePage(quote(), cfg);
        expect(html).toContain('Purchase order number (optional)');
        expect(html).toContain('VAT number (optional)');
        expect(html).toContain('name="poNumber" maxlength="64" autocomplete="off" value=""');
        expect(html).not.toContain('Your PO number<strong>');
        // A real company name with an ampersand is shown, escaped once.
        expect(html).toContain('Accountancy Payroll &amp; Taxation Limited');
    });

    it('customer page: no accept form in the staff preview or once accepted, but the references still show', () => {
        const preview = renderQuotePage(quote({ poNumber: '1562/2026' }), cfg, { preview: true });
        expect(preview).not.toContain('name="poNumber"');
        expect(preview).toContain('Your PO number<strong>1562/2026</strong>');
        const accepted = renderQuotePage(quote({ status: 'accepted', poNumber: '1562/2026' }), cfg);
        expect(accepted).not.toContain('name="poNumber"');
        expect(accepted).toContain('Your PO number<strong>1562/2026</strong>');
    });

    it('customer e-mail: a row in the summary box, escaped in the HTML, plain in the text part', () => {
        const { html, text } = customerQuoteMail({ q: evil, cfg, kind: 'quote', body: 'Hi', quoteUrl: 'https://shop.test/q' });
        expect(html).not.toContain('<script>alert(1)</script>');
        expect(html).not.toContain('<img src=x');
        expect(html).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(text).toContain('Your PO number: "><script>alert(1)</script>');
        expect(text).toContain('VAT number: GB<img src=x onerror=alert(2)>');
        const plain = customerQuoteMail({ q: quote(), cfg, kind: 'quote', body: 'Hi', quoteUrl: 'https://shop.test/q' });
        expect(plain.text).not.toContain('PO number');
    });

    it('staff e-mail rows are escaped too', () => {
        const { html } = staffMail(cfg, { heading: 'Quote accepted', rows: referenceRows(evil, 'store') });
        expect(html).toContain('PO number');
        expect(html).not.toContain('<script>alert(1)</script>');
        expect(html).toContain('&quot;&gt;&lt;script&gt;');
    });

    it('PDF: printed under "Prepared for", PDF syntax escaped', () => {
        const content = inflate(renderQuotePdf(quote({ poNumber: 'PO (77) \\ x', customerVatNumber: 'GB 482 9301 62' }), cfg));
        expect(content).toContain('(Your PO number)');
        expect(content).toContain('(PO \\(77\\) \\\\ x)');
        expect(content).toContain('(VAT number)');
        expect(content).toContain('(GB 482 9301 62)');
        expect(inflate(renderQuotePdf(quote(), cfg))).not.toContain('Your PO number');
    });

    it('PDF: a long PO number wraps instead of being cut', () => {
        const po = 'PURCHASE-ORDER-' + '1234567890'.repeat(5);
        const content = inflate(renderQuotePdf(quote({ poNumber: po.slice(0, 64) }), cfg));
        const printed = [...content.matchAll(/\(([^()]*)\) Tj/g)].map(m => m[1]).join('');
        expect(printed).toContain(po.slice(0, 64).replace(/\s/g, ''));
    });

    it('Slack: customer text cannot become a link in the store\'s channel', () => {
        const slack = webhookPayload('slack', 'quote_accepted', quote({ customerCompany: '<https://evil.test|Open the quote>' }), '', new Date(), { adminUrl: 'https://shop.test/a', site: '' });
        expect(slack.text).toContain('&lt;https://evil.test|Open the quote&gt;');
        expect(slack.text).toMatch(/<https:\/\/shop\.test\/a\?quote=8\|Open the quote>$/);
    });
});

describe('the references in events, webhooks and the CSV', () => {
    it('EventBus payload and webhook summary carry them', () => {
        const q = quote({ poNumber: '1562/2026', customerVatNumber: 'GB1' });
        expect(eventQuote(q)).toMatchObject({ poNumber: '1562/2026', customerVatNumber: 'GB1' });
        expect(eventQuote(quote())).toMatchObject({ poNumber: '', customerVatNumber: '' });
        const s = webhookSummary(q, null);
        expect(s.po_number).toBe('1562/2026');
        expect(s.customer.vat_number).toBe('GB1');
    });

    it('CSV: two columns appended (earlier columns keep their positions), formula-safe', async () => {
        const headers = QuotationProService.CSV_HEADERS;
        // 0.13.0 appended "Part number" after them.
        expect(headers.slice(-3, -1)).toEqual(['PO number', 'VAT number']);
        expect(headers.indexOf('Subtotal')).toBe(16);
        const rows = [{ ...quote({ poNumber: '=HYPERLINK("x")', customerVatNumber: 'GB1' }), createdAt: new Date('2026-12-01T00:00:00Z') }];
        const pro = new QuotationProService({ isPremium: () => true, sql: { query: async (sql: string) => (/FROM quotation_line/.test(sql) ? [] : rows) } } as any);
        const csv = await pro.reportCsv(new Date('2026-12-01'), new Date('2026-12-31'));
        const line = csv.split('\r\n')[1];
        expect(line.endsWith(`"'=HYPERLINK(""x"")",GB1,`)).toBe(true);
    });
});
