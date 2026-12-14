// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import * as zlib from 'zlib';

import {
    carryPartNumbers, checkVariantCustomField, cleanPartNumber, compilePattern, customerLineCode, customFieldColumn, isSafeColumn,
    partDisplay, pickTranslated, publishablePartNumber, staffLineCodes, DEFAULT_PART_LABEL, PART_NUMBER_MAX,
} from '../src/part-numbers';
import { renderQuotePage } from '../src/templates';
import { renderQuotePdf } from '../src/pdf';
import { eventQuote } from '../src/events';
import { webhookSummary, WEBHOOK_MAX_LINES } from '../src/webhooks';
import { quoteVersion } from '../src/quote-version';
import { QuotationProService } from '../src/pro.service';
import { DEFAULT_CONFIG } from '../src/types';

const MS_PATTERN = '^[A-Z0-9]{2,4}-\\d{5}$';
const cfg: any = { ...DEFAULT_CONFIG, channelId: 1, businessName: 'Acme' };
const line = (over: any = {}) => ({
    productVariantId: 73, sku: 'P73-08328202524', partNumber: null as any, description: 'Windows Server 2025 Standard',
    quantity: 1, unitPricePence: 10000, lineDiscountPercent: 0, totalPence: 10000, ...over,
});
const quote = (lines: any[], over: any = {}) => ({
    id: 8, channelId: 1, reference: 'Q-2026-0006', status: 'viewed', currency: 'GBP', token: 'a'.repeat(48),
    customerName: 'P', customerCompany: 'C', customerEmail: 'p@example.org',
    discountType: 'none', discountValue: 0, vatRate: 20, pricesIncludeTax: 0, lines,
    subTotalPence: 10000, discountPence: 0, vatPence: 2000, totalPence: 12000,
    createdAt: '2026-12-11T10:00:00Z', validUntil: '2099-12-31T23:59:59Z', ...over,
});
const inflate = (pdf: Buffer) => zlib.inflateSync(Buffer.from(/stream\n([\s\S]*?)\nendstream/.exec(pdf.toString('latin1'))![1], 'latin1')).toString('latin1');

describe('part numbers: pattern', () => {
    const { re } = compilePattern(MS_PATTERN);
    it('accepts a Microsoft part number and nothing else', () => {
        expect(publishablePartNumber('EP2-25205', re)).toBe('EP2-25205');
        expect(publishablePartNumber('  9EM-00652 ', re)).toBe('9EM-00652');
        expect(publishablePartNumber('P73-08328202524', re)).toBe('');      // the internal stock code
        expect(publishablePartNumber('ep2-25205', re)).toBe('');            // case matters
        expect(publishablePartNumber('EP2-2520', re)).toBe('');
        expect(publishablePartNumber('Windows Server 2025', re)).toBe('');
        expect(publishablePartNumber('', re)).toBe('');
        expect(publishablePartNumber(null, re)).toBe('');
    });
    it('without a pattern any cleaned value is used', () => {
        expect(compilePattern(undefined)).toEqual({ re: null });
        expect(compilePattern('')).toEqual({ re: null });
        expect(publishablePartNumber(' ABC 123 ', null)).toBe('ABC 123');
    });
    it('an invalid pattern is reported, not thrown', () => {
        const bad = compilePattern('^[A-Z');
        expect(bad.re).toBeNull();
        expect(bad.error).toMatch(/not a valid regular expression/);
        expect(compilePattern(42 as any).error).toMatch(/must be a string/);
    });
    it('a global pattern does not alternate between calls', () => {
        const { re: g } = compilePattern(MS_PATTERN);
        const sticky = new RegExp(g!.source, 'g');
        expect([1, 2, 3].map(() => publishablePartNumber('EP2-25205', sticky))).toEqual(['EP2-25205', 'EP2-25205', 'EP2-25205']);
    });
});

describe('part numbers: sanitising', () => {
    it('trims, strips control characters and tags, caps at 64', () => {
        expect(cleanPartNumber('  EP2-25205  ')).toBe('EP2-25205');
        expect(cleanPartNumber('EP2\u0000-\u000725205')).toBe('EP2 - 25205');
        expect(cleanPartNumber('<b>EP2-25205</b>')).toBe('EP2-25205');
        expect(cleanPartNumber('<script>alert(1)</script>X')).toBe('alert(1)X');
        expect(cleanPartNumber('a​b')).toBe('ab');
        expect(cleanPartNumber('x'.repeat(200))).toHaveLength(PART_NUMBER_MAX);
        expect(cleanPartNumber(null)).toBe('');
        expect(cleanPartNumber(undefined)).toBe('');
        expect(cleanPartNumber(12345)).toBe('12345');
    });
});

describe('part numbers: what customers and staff see', () => {
    const show = partDisplay({ customField: 'mpn' });
    const hide = partDisplay({ customField: 'mpn', hideSku: true, label: 'Part no.' });
    it('defaults: "Part no." and the SKU still shown', () => {
        expect(show).toEqual({ label: DEFAULT_PART_LABEL, hideSku: false });
        expect(partDisplay(undefined)).toEqual({ label: 'Part no.', hideSku: false });
        expect(partDisplay({ customField: 'mpn', label: '  <i>MPN</i> ' }).label).toBe('MPN');
    });
    it('a part number is shown with its label, whatever hideSku says', () => {
        expect(customerLineCode(line({ partNumber: 'EP2-25205' }), show)).toBe('Part no. EP2-25205');
        expect(customerLineCode(line({ partNumber: 'EP2-25205' }), hide)).toBe('Part no. EP2-25205');
    });
    it('no part number: the SKU as before, or no code at all under hideSku', () => {
        expect(customerLineCode(line(), show)).toBe('P73-08328202524');
        expect(customerLineCode(line(), hide)).toBe('');
        expect(customerLineCode(line({ sku: '' }), show)).toBe('');
        expect(customerLineCode(line({ partNumber: '   ' }), hide)).toBe('');
    });
    it('staff see both codes', () => {
        expect(staffLineCodes(line({ partNumber: 'EP2-25205' }), hide)).toBe('SKU P73-08328202524 · Part no. EP2-25205');
        expect(staffLineCodes(line(), hide)).toBe('SKU P73-08328202524');
        expect(staffLineCodes(line({ sku: '', partNumber: 'X' }), show)).toBe('Part no. X');
        expect(staffLineCodes(line({ sku: '' }), show)).toBe('');
    });
});

describe('part numbers: the customer page and PDF', () => {
    const hide = partDisplay({ customField: 'mpn', hideSku: true });
    const show = partDisplay({ customField: 'mpn' });
    const lines = [line({ partNumber: 'EP2-25205' }), line({ productVariantId: 91, sku: 'EES-DG7GMGF0DST4', description: 'Office' })];
    it('page: part number shown, the internal SKU never under hideSku', () => {
        const html = renderQuotePage(quote(lines), cfg, { codes: hide });
        expect(html).toContain('Part no. EP2-25205');
        expect(html).not.toContain('P73-08328202524');
        expect(html).not.toContain('EES-DG7GMGF0DST4');
    });
    it('page: without hideSku a line with no part number shows its SKU (as before)', () => {
        const html = renderQuotePage(quote(lines), cfg, { codes: show });
        expect(html).toContain('Part no. EP2-25205');
        expect(html).not.toContain('P73-08328202524');
        expect(html).toContain('EES-DG7GMGF0DST4');
    });
    it('page: without the option, unchanged (SKU shown)', () => {
        expect(renderQuotePage(quote([line()]), cfg)).toContain('<div class="sku">P73-08328202524</div>');
    });
    it('page: the part number and label are HTML-escaped', () => {
        const html = renderQuotePage(quote([line({ partNumber: 'A&B "1"' })]), cfg, { codes: { label: 'P<n>', hideSku: true } });
        expect(html).toContain('P&lt;n&gt; A&amp;B &quot;1&quot;');
    });
    it('PDF: the same rule', () => {
        const pdf = inflate(renderQuotePdf(quote(lines), cfg, null, { codes: hide }));
        expect(pdf).toContain('Part no. EP2-25205');
        expect(pdf).not.toContain('P73-08328202524');
        expect(pdf).not.toContain('EES-DG7GMGF0DST4');
        expect(inflate(renderQuotePdf(quote([line()]), cfg))).toContain('P73-08328202524');
    });
});

describe('part numbers: the fingerprint', () => {
    it('a quote without part numbers keeps the fingerprint it had before 0.13.0', () => {
        const before = quote([line()]);
        const withEmpty = quote([line({ partNumber: '' })]);
        const withNull = quote([{ ...line(), partNumber: null }]);
        const noField = quote([(({ partNumber, ...rest }) => rest)(line())]);
        expect(quoteVersion(withEmpty)).toBe(quoteVersion(before));
        expect(quoteVersion(withNull)).toBe(quoteVersion(before));
        expect(quoteVersion(noField)).toBe(quoteVersion(before));
    });
    it('setting or changing a part number changes it', () => {
        const a = quoteVersion(quote([line({ partNumber: 'EP2-25205' })]));
        expect(a).not.toBe(quoteVersion(quote([line()])));
        expect(a).not.toBe(quoteVersion(quote([line({ partNumber: 'EP2-25279' })])));
    });
});

describe('part numbers: events, webhooks, templates', () => {
    it('events carry both codes per line', () => {
        const e = eventQuote(quote([line({ partNumber: 'EP2-25205' })]));
        expect(e.lines).toEqual([expect.objectContaining({ sku: 'P73-08328202524', partNumber: 'EP2-25205', productVariantId: 73 })]);
        expect(eventQuote(quote([])).lines).toEqual([]);
        expect(eventQuote({ id: 1 }).lines).toEqual([]);
    });
    it('webhooks carry both codes, capped at 50 lines', () => {
        const s = webhookSummary(quote([line({ partNumber: 'EP2-25205' })]), null);
        expect(s.lines[0]).toEqual(expect.objectContaining({ sku: 'P73-08328202524', part_number: 'EP2-25205' }));
        expect(s.line_count).toBe(1);
        const many = webhookSummary(quote(Array.from({ length: 80 }, (_, i) => line({ description: 'x'.repeat(500), position: i }))), null);
        expect(many.lines).toHaveLength(WEBHOOK_MAX_LINES);
        expect(many.line_count).toBe(80);
        expect(many.lines[0].description).toHaveLength(200);
    });
    it('templates keep a part number', () => {
        const t = QuotationProService.templateData(quote([line({ partNumber: 'EP2-25205' }), line()]));
        expect(t.lines.map((l: any) => l.partNumber)).toEqual(['EP2-25205', '']);
    });
});

describe('part numbers: the host custom field', () => {
    const cf = (fields: any[]) => ({ ProductVariant: fields });
    it('a string or text field works; a localized one is read from the translation table', () => {
        expect(checkVariantCustomField(cf([{ name: 'mpn', type: 'string' }]), 'mpn')).toEqual({ ok: true, localized: false });
        expect(checkVariantCustomField(cf([{ name: 'mpn', type: 'text' }]), 'mpn')).toEqual({ ok: true, localized: false });
        expect(checkVariantCustomField(cf([{ name: 'mpn', type: 'localeString' }]), 'mpn')).toEqual({ ok: true, localized: true });
    });
    it('missing, list, secret, relation and non-text fields are refused with a reason', () => {
        expect(checkVariantCustomField(cf([]), 'mpn').reason).toMatch(/not a ProductVariant custom field/);
        expect(checkVariantCustomField(undefined, 'mpn').ok).toBe(false);
        expect(checkVariantCustomField({ Product: [{ name: 'mpn', type: 'string' }] }, 'mpn').ok).toBe(false);
        expect(checkVariantCustomField(cf([{ name: 'mpn', type: 'string', list: true }]), 'mpn').reason).toMatch(/list/);
        expect(checkVariantCustomField(cf([{ name: 'mpn', type: 'string', secret: true }]), 'mpn').reason).toMatch(/secret/);
        expect(checkVariantCustomField(cf([{ name: 'mpn', type: 'relation' }]), 'mpn').reason).toMatch(/type relation/);
        expect(checkVariantCustomField(cf([{ name: 'mpn', type: 'int' }]), 'mpn').ok).toBe(false);
        expect(checkVariantCustomField(cf([{ name: 'mpn', type: 'string' }]), '').reason).toMatch(/empty/);
        expect(checkVariantCustomField(cf([{ name: 'a`b', type: 'string' }]), 'a`b').reason).toMatch(/not a valid/);
    });
    it('column names follow Vendure\'s default naming', () => {
        expect(customFieldColumn('mpn')).toBe('customFieldsMpn');
        expect(customFieldColumn('poNumber')).toBe('customFieldsPonumber');
        expect(customFieldColumn('manufacturerPartNumber')).toBe('customFieldsManufacturerpartnumber');
        expect(isSafeColumn('customFieldsMpn')).toBe(true);
        expect(isSafeColumn('customFields`x')).toBe(false);
        expect(isSafeColumn('a b')).toBe(false);
        expect(isSafeColumn('')).toBe(false);
    });
    it('localized values: the preferred language first, else any usable one', () => {
        const { re } = compilePattern(MS_PATTERN);
        const rows = [{ languageCode: 'de', partNumber: 'DE1-11111' }, { languageCode: 'en', partNumber: 'EN1-11111' }, { languageCode: 'fr', partNumber: 'bad' }];
        expect(pickTranslated(rows, ['fr', 'en'], re)).toBe('EN1-11111');
        expect(pickTranslated(rows, ['de', 'en'], re)).toBe('DE1-11111');
        expect(pickTranslated([{ languageCode: 'de', partNumber: 'DE1-11111' }], ['en'], re)).toBe('DE1-11111');
        expect(pickTranslated([{ languageCode: 'en', partNumber: 'bad' }], ['en'], re)).toBe('');
    });
});

describe('part numbers: edits that do not send them', () => {
    const previous = [{ productVariantId: 73, partNumber: 'EP2-25205' }, { productVariantId: 79, partNumber: 'EP2-25279' }, { productVariantId: null, partNumber: 'X-1' }];
    it('a line left without one keeps the stored part number at its position for the same variant', () => {
        const out = carryPartNumbers([{ productVariantId: 73 }, { productVariantId: 79 }, { productVariantId: null }], previous);
        expect(out.map(l => l.partNumber)).toEqual(['EP2-25205', 'EP2-25279', 'X-1']);
    });
    it('a different variant at that position does not inherit it', () => {
        const out = carryPartNumbers([{ productVariantId: 79 }, { productVariantId: 73 }], previous);
        expect(out.map(l => l.partNumber)).toEqual([undefined, undefined]);
    });
    it('a line that sends one (even empty) keeps what it sent', () => {
        const out = carryPartNumbers([{ productVariantId: 73, partNumber: 'TYPED-1' }, { productVariantId: 79, partNumber: '' }], previous);
        expect(out.map(l => l.partNumber)).toEqual(['TYPED-1', '']);
    });
    it('a new quote has nothing to carry', () => {
        expect(carryPartNumbers([{ productVariantId: 73 }], null)).toEqual([{ productVariantId: 73 }]);
    });
});

describe('part numbers: the CSV report', () => {
    it('"Part number" is the last column: the lines\' part numbers in order, "; "-separated', async () => {
        expect(QuotationProService.CSV_HEADERS.slice(-1)).toEqual(['Part number']);
        const rows = [{ ...quote([]), id: 8, createdAt: new Date('2026-12-01T00:00:00Z') }, { ...quote([]), id: 9, reference: 'Q-2026-0007', createdAt: new Date('2026-12-02T00:00:00Z') }];
        const parts = [{ quoteId: 8, partNumber: 'EP2-25205' }, { quoteId: 8, partNumber: 'EP2-25279' }, { quoteId: 9, partNumber: '=cmd' }];
        const pro = new QuotationProService({ isPremium: () => true, sql: { query: async (sql: string) => (/FROM quotation_line/.test(sql) ? parts : rows) } } as any);
        const csv = (await pro.reportCsv(new Date('2026-12-01'), new Date('2026-12-31'))).split('\r\n');
        expect(csv[1].endsWith(',EP2-25205; EP2-25279')).toBe(true);
        expect(csv[2].endsWith(`,'=cmd`)).toBe(true);
    });
});
