// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as http from 'http';
import * as zlib from 'zlib';

import { approvalGateMessage, approvalHash, approvalReasons, approvalStatus, canDecide, discountOffList } from '../src/approvals';
import { csvAmount, csvCell, csvLine } from '../src/csv';
import { currencyStep, depositPctFor, splitDeposit } from '../src/deposits';
import { eventQuote, PUBLISHED_EVENT_TYPES } from '../src/events';
import { resolvePayLinkProvider } from '../src/pay-links';
import { encodeWinAnsi, renderQuotePdf, wrapText } from '../src/pdf';
import { activeSteps, defaultProSettings, limitFor, normaliseLimits, sanitizeProSettings, toMinor } from '../src/pro-settings';
import { QuotationProService } from '../src/pro.service';
import { deliverWebhook, isPrivateAddress, reportSource, signWebhook, validateWebhookUrl, webhookPayload } from '../src/webhooks';
import { DEFAULT_CONFIG } from '../src/types';

const quote = (over: any = {}) => ({
    id: 12, channelId: 1, reference: 'Q-2026-0012', status: 'draft', currency: 'GBP', token: 'a'.repeat(48),
    customerName: 'Ada Lovelace', customerCompany: 'Analytical Ltd', customerEmail: 'ada@example.org',
    discountType: 'percent', discountValue: 10, vatRate: 20,
    lines: [
        { productVariantId: 3, sku: 'SKU-1', description: 'Widget', quantity: 4, unitPricePence: 2500, lineDiscountPercent: 0, totalPence: 10000 },
        { productVariantId: null, sku: '', description: 'Install', quantity: 1, unitPricePence: 5000, lineDiscountPercent: 20, totalPence: 4000 },
    ],
    subTotalPence: 14000, discountPence: 1400, vatPence: 2520, totalPence: 15120,
    createdAt: '2026-11-01T10:00:00Z', validUntil: '2026-12-01T10:00:00Z',
    ...over,
});

describe('amount limits per currency', () => {
    it('normalises the typed list and reads one limit per currency, a bare number for the rest', () => {
        expect(normaliseLimits('gbp 5,000.50; 300 eur, 70')).toBe('EUR 300, GBP 5000.50, 70');
        expect(limitFor('GBP 5000, EUR 6000, 7000', 'GBP')).toBe(500000);
        expect(limitFor('GBP 5000, EUR 6000, 7000', 'eur')).toBe(600000);
        expect(limitFor('GBP 5000, EUR 6000, 7000', 'USD')).toBe(700000);
        expect(limitFor('GBP 5000', 'USD')).toBeNull();
        expect(limitFor('', 'GBP')).toBeNull();
        expect(normaliseLimits('lots, -5, GBP abc')).toBe('');
        expect(toMinor('12.5')).toBe(1250);
        expect(toMinor('12.345')).toBeNull();
    });

    it('sanitises settings: clamps, keeps valid approver e-mails, stamps followupsSince when a step is switched on', () => {
        const s = sanitizeProSettings({
            depositPct: '150', approvalMaxPct: '12.345', approvers: 'Boss@Example.com, not-an-email, boss@example.com',
            followups: [{ enabled: true, days: 0, subject: 'Hi {{reference}}', body: 'Body' }],
            webhooks: [{ url: 'https://hooks.example.com/x', format: 'evil', events: ['quote_sent', 'nope'] }],
        });
        expect(s.depositPct).toBe(100);
        expect(s.approvalMaxPct).toBe(12.35);
        expect(s.approvers).toEqual(['boss@example.com']);
        expect(s.followups).toHaveLength(3);
        expect(s.followups[0]).toMatchObject({ enabled: true, days: 1 });
        expect(s.followupsSince).toMatch(/^\d{4}-/);
        expect(activeSteps(s).map(x => x.n)).toEqual([1]);
        expect(s.webhooks[0]).toMatchObject({ format: 'json', events: ['quote_sent'], enabled: true });
        expect(s.webhooks[0].id).toMatch(/^[a-z0-9]{12}$/);
        // A patch keeps what it does not mention.
        const p = sanitizeProSettings({ depositPct: 25 }, s);
        expect(p.approvers).toEqual(['boss@example.com']);
        expect(p.depositPct).toBe(25);
    });
});

describe('discount approval', () => {
    const settings = (over: any = {}) => ({ ...defaultProSettings(), ...over });

    it('measures the discount off list value (line and quote discounts together)', () => {
        // list 4×2500 + 5000 = 15000; net 14000 − 1400 = 12600; off 2400 = 16%
        expect(discountOffList(quote())).toEqual({ list: 15000, amount: 2400, pct: 16 });
    });

    it('counts a VAT-inclusive quote in its own prices: VAT is not discount', () => {
        // Gross unit prices (20% VAT inside): 2 × £120.00, no discount at all.
        const plain = { pricesIncludeTax: 1, currency: 'GBP', vatRate: 20, lines: [{ quantity: 2, unitPricePence: 12000, lineDiscountPercent: 0 }],
            subTotalPence: 20000, discountPence: 0, vatPence: 4000, totalPence: 24000 };
        expect(discountOffList(plain)).toEqual({ list: 24000, amount: 0, pct: 0 });
        expect(approvalReasons(plain, settings({ approvalMaxPct: 5 }))).toEqual([]);
        // 10% off the same lines: £24.00 off £240.00 gross, whatever the VAT split.
        const off = { ...plain, discountType: 'percent', discountValue: 10, subTotalPence: 18000, discountPence: 0, vatPence: 3600, totalPence: 21600 };
        expect(discountOffList(off)).toEqual({ list: 24000, amount: 2400, pct: 10 });
        expect(approvalReasons(off, settings({ approvalMaxPct: 9 }))).toEqual(['the discount of 10% is over the 9% limit']);
        expect(approvalReasons(off, settings({ approvalMaxAmount: 'GBP 24' }))).toEqual([]);
        expect(approvalReasons(off, settings({ approvalMaxAmount: 'GBP 23.99' }))).toEqual(['the discount of £24.00 is over the £23.99 limit']);
    });

    it('gives a reason for each limit crossed, in the quote currency', () => {
        expect(approvalReasons(quote(), settings({ approvalMaxPct: 15 }))).toEqual(['the discount of 16% is over the 15% limit']);
        expect(approvalReasons(quote(), settings({ approvalMaxPct: 20 }))).toEqual([]);
        expect(approvalReasons(quote(), settings({ approvalMaxAmount: 'GBP 20' }))).toEqual(['the discount of £24.00 is over the £20.00 limit']);
        expect(approvalReasons(quote({ currency: 'EUR' }), settings({ approvalMaxAmount: 'GBP 20' }))).toEqual([]);
        expect(approvalReasons(quote(), settings({ approvalAbove: '150' }))).toEqual(['the total of £151.20 is over £150.00']);
    });

    it('an approval counts only for the exact version approved (any edit makes it stale)', () => {
        const s = settings({ approvalMaxPct: 10 });
        const q = quote();
        expect(approvalStatus(q, s, null)).toBe('needed');
        const row = { state: 'approved', hash: approvalHash(q) };
        expect(approvalStatus(q, s, row)).toBe('approved');
        const edited = quote({ lines: [{ ...q.lines[0], quantity: 5, totalPence: 12500 }, q.lines[1]] });
        expect(approvalStatus(edited, s, row)).toBe('stale');
        expect(approvalStatus(q, s, { state: 'pending', hash: approvalHash(q) })).toBe('pending');
        expect(approvalStatus(quote({ discountType: 'none', discountPence: 0, lines: [{ ...q.lines[0] }], subTotalPence: 10000, totalPence: 12000 }), s, null)).toBe('not_needed');
        // Customer details are not part of the approved version.
        expect(approvalHash(quote({ customerName: 'Someone else' }))).toBe(approvalHash(q));
    });

    it('holds a send with a message for every state but approved / not needed', () => {
        expect(approvalGateMessage('approved', ['x'])).toBeNull();
        expect(approvalGateMessage('not_needed', [])).toBeNull();
        for (const st of ['needed', 'pending', 'rejected', 'stale'] as const) expect(approvalGateMessage(st, ['x'])).toContain('(x)');
    });

    it('approvers: the list, else SuperAdmins; the preparer only as the sole listed approver with self-approval on', () => {
        const s = settings({ approvers: ['boss@example.com', 'cfo@example.com'] });
        expect(canDecide({ approverEmail: 'boss@example.com', isSuperAdmin: false, settings: s, preparerEmail: 'rep@example.com' }).ok).toBe(true);
        expect(canDecide({ approverEmail: 'rep@example.com', isSuperAdmin: true, settings: s, preparerEmail: 'x@example.com' }).ok).toBe(false);
        expect(canDecide({ approverEmail: 'boss@example.com', isSuperAdmin: false, settings: s, preparerEmail: 'BOSS@example.com' }).ok).toBe(false);
        const sole = settings({ approvers: ['boss@example.com'], approvalSelfSole: true });
        expect(canDecide({ approverEmail: 'boss@example.com', isSuperAdmin: false, settings: sole, preparerEmail: 'boss@example.com' }).ok).toBe(true);
        expect(canDecide({ approverEmail: 'any@example.com', isSuperAdmin: true, settings: settings(), preparerEmail: '' }).ok).toBe(true);
        expect(canDecide({ approverEmail: 'any@example.com', isSuperAdmin: false, settings: settings(), preparerEmail: '' }).ok).toBe(false);
    });
});

describe('deposits: exact minor-unit maths', () => {
    it('deposit + balance always equal the total', () => {
        for (const total of [1, 99, 100, 101, 15120, 333333, 2_147_483_647]) {
            for (const p of [0.01, 10, 12.5, 33.33, 50, 99.99]) {
                const [d, b] = splitDeposit(total, p, 'GBP');
                expect(d + b).toBe(total);
                expect(d).toBeGreaterThanOrEqual(0);
                expect(b).toBeGreaterThanOrEqual(0);
            }
        }
    });

    it('rounds half up in integer arithmetic', () => {
        expect(splitDeposit(15120, 25, 'GBP')).toEqual([3780, 11340]);
        expect(splitDeposit(1001, 50, 'GBP')).toEqual([501, 500]); // 500.5 → 501
        expect(splitDeposit(333, 33.33, 'GBP')).toEqual([111, 222]); // 110.9889 → 111
        expect(splitDeposit(10000, 33.335, 'GBP')).toEqual([3334, 6666]); // pct to 2 dp: 33.34
    });

    it('zero-decimal currencies take whole units', () => {
        expect(currencyStep('JPY')).toBe(100);
        expect(currencyStep('GBP')).toBe(1);
        const [d, b] = splitDeposit(1234500, 30, 'JPY'); // ¥12,345 × 30% = ¥3,703.5 → ¥3,704
        expect(d).toBe(370400);
        expect(d % 100).toBe(0);
        expect(d + b).toBe(1234500);
    });

    it('no deposit when it would be nothing or everything', () => {
        expect(splitDeposit(100, 0, 'GBP')).toEqual([0, 100]);
        expect(splitDeposit(100, 100, 'GBP')).toEqual([0, 100]);
        expect(splitDeposit(1, 10, 'GBP')).toEqual([0, 1]);
        expect(splitDeposit(0, 50, 'GBP')).toEqual([0, 0]);
        expect(splitDeposit(100, 10, 'JPY')).toEqual([0, 100]);
    });

    it('the rule: per-quote override, else the setting above the threshold for the currency', () => {
        const s = { ...defaultProSettings(), depositPct: 30, depositAbove: 'GBP 1000' };
        expect(depositPctFor({ totalPence: 100000, currency: 'GBP' }, s)).toBe(0);
        expect(depositPctFor({ totalPence: 100001, currency: 'GBP' }, s)).toBe(30);
        expect(depositPctFor({ totalPence: 999999, currency: 'EUR' }, s)).toBe(0);
        expect(depositPctFor({ totalPence: 5, currency: 'GBP' }, s, { overrideMode: 'pct', overridePct: 50 })).toBe(50);
        expect(depositPctFor({ totalPence: 999999, currency: 'GBP' }, s, { overrideMode: 'none', overridePct: 0 })).toBe(0);
        expect(depositPctFor({ totalPence: 999999, currency: 'GBP' }, { ...s, depositAbove: '' })).toBe(30);
    });
});

describe('webhooks', () => {
    it('refuses private, loopback, link-local, CGNAT, documentation and mapped addresses', () => {
        for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.25', '169.254.169.254', '100.64.0.1', '0.0.0.0',
            '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '2001:db8::1', '64:ff9b::a00:1', 'not-an-ip']) {
            expect(isPrivateAddress(ip), ip).toBe(true);
        }
        for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4009:81f::200e']) {
            expect(isPrivateAddress(ip), ip).toBe(false);
        }
    });

    it('validates URLs: scheme, credentials, port, local names and every resolved address', async () => {
        const lookup = async (h: string) => (h === 'hooks.example.com' ? ['93.184.216.34'] : h === 'rebind.example.com' ? ['93.184.216.34', '10.0.0.5'] : []);
        expect((await validateWebhookUrl('https://hooks.example.com/a?b=1', { lookup })).ok).toBe(true);
        expect((await validateWebhookUrl('ftp://hooks.example.com/', { lookup })).reason).toMatch(/https/);
        expect((await validateWebhookUrl('https://u:p@hooks.example.com/', { lookup })).reason).toMatch(/user name/);
        expect((await validateWebhookUrl('https://hooks.example.com:8443/', { lookup })).reason).toMatch(/standard port/);
        expect((await validateWebhookUrl('http://localhost/', { lookup })).ok).toBe(false);
        expect((await validateWebhookUrl('http://db.internal/', { lookup })).ok).toBe(false);
        expect((await validateWebhookUrl('http://127.0.0.1/', { lookup })).ok).toBe(false);
        expect((await validateWebhookUrl('http://[::1]/', { lookup })).ok).toBe(false);
        expect((await validateWebhookUrl('https://rebind.example.com/', { lookup })).ok).toBe(false);
        expect((await validateWebhookUrl('https://nowhere.example.com/', { lookup })).reason).toMatch(/DNS/);
        expect((await validateWebhookUrl('http://127.0.0.1:9/', { allowPrivate: true })).ok).toBe(true);
    });

    it('signs timestamp.body with HMAC-SHA256', () => {
        const crypto = require('crypto');
        const want = 'sha256=' + crypto.createHmac('sha256', 'secret').update('1700000000.{"a":1}').digest('hex');
        expect(signWebhook('secret', '{"a":1}', 1700000000)).toBe(want);
    });

    it('builds JSON, Slack and Teams payloads', () => {
        const q = { ...quote(), status: 'accepted', sentAt: '2026-11-02T00:00:00Z', requestSource: 'basket' };
        const at = new Date('2026-11-03T00:00:00Z');
        const json = webhookPayload('json', 'quote_accepted', q, 'Accepted by "Ada"', at, { adminUrl: 'https://shop.test/admin/extensions/quotations', site: 'https://shop.test' });
        expect(json).toMatchObject({ event: 'quote_accepted', occurred_at: at.toISOString(), detail: 'Accepted by "Ada"' });
        expect(json.quote).toMatchObject({ reference: 'Q-2026-0012', total_minor: 15120, total: '151.20', total_formatted: '£151.20', source: 'cart', paid: false });
        expect(json.quote.link).toBe('https://shop.test/admin/extensions/quotations?quote=12');
        const slack = webhookPayload('slack', 'quote_accepted', q, '', at, { adminUrl: 'https://shop.test/a', site: '' });
        expect(slack.text).toBe('Accepted: quote Q-2026-0012 for Analytical Ltd (£151.20) <https://shop.test/a?quote=12|Open the quote>');
        const teams = webhookPayload('teams', 'quote_paid', q, '', at, { adminUrl: null, site: '', accent: '#0F766E' });
        expect(teams).toMatchObject({ '@type': 'MessageCard', themeColor: '0F766E', title: 'Paid: quote Q-2026-0012 for Analytical Ltd (£151.20)' });
        expect(reportSource('')).toBe('manual');
        expect(reportSource('product:office')).toBe('product');
    });

    describe('delivery', () => {
        let server: http.Server;
        let port = 0;
        const seen: any[] = [];
        beforeAll(async () => {
            server = http.createServer((req, res) => {
                let body = '';
                req.on('data', c => { body += c; });
                req.on('end', () => {
                    seen.push({ url: req.url, headers: req.headers, body });
                    if (req.url === '/redirect') { res.writeHead(302, { location: 'http://169.254.169.254/' }); res.end(); return; }
                    res.writeHead(req.url === '/fail' ? 500 : 204); res.end();
                });
            });
            await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
            port = (server.address() as any).port;
        });
        afterAll(() => new Promise<void>(r => server.close(() => r())));

        it('posts the body with the headers, reports HTTP errors and never follows redirects', async () => {
            const ok = await deliverWebhook(`http://127.0.0.1:${port}/ok`, '{"x":1}', { 'X-Hulo-Signature': 'sha256=abc' }, { allowPrivate: true });
            expect(ok).toEqual({ ok: true, code: 204, error: '' });
            expect(seen[0]).toMatchObject({ url: '/ok', body: '{"x":1}' });
            expect(seen[0].headers['x-hulo-signature']).toBe('sha256=abc');
            expect(await deliverWebhook(`http://127.0.0.1:${port}/fail`, '{}', {}, { allowPrivate: true })).toEqual({ ok: false, code: 500, error: 'HTTP 500' });
            expect(await deliverWebhook(`http://127.0.0.1:${port}/redirect`, '{}', {}, { allowPrivate: true })).toEqual({ ok: false, code: 302, error: 'HTTP 302' });
            expect(seen.filter(s => s.url === '/redirect')).toHaveLength(1);
        });

        it('refuses a private address at send time unless private webhooks are allowed', async () => {
            const r = await deliverWebhook(`http://127.0.0.1:${port}/ok`, '{}', {});
            expect(r.ok).toBe(false);
            expect(r.error).toMatch(/private network|standard port/);
        });
    });
});

describe('server-side PDF', () => {
    const cfg = { ...DEFAULT_CONFIG, channelId: 1, businessName: 'ELITE Software', addressText: '1 High St\nLondon', footerNote: 'VAT GB123' } as any;

    it('is a well-formed PDF with an xref that points at every object', () => {
        const pdf = renderQuotePdf(quote({ status: 'sent', notes: 'Thank you', terms: 'Net 30' }), cfg, 'https://shop.test/quotations/quote/abc');
        const s = pdf.toString('latin1');
        expect(s.startsWith('%PDF-1.4')).toBe(true);
        expect(s.trimEnd().endsWith('%%EOF')).toBe(true);
        const xrefAt = Number(/startxref\n(\d+)\n%%EOF/.exec(s)![1]);
        expect(s.slice(xrefAt, xrefAt + 4)).toBe('xref');
        const offsets = [...s.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map(m => Number(m[1]));
        offsets.forEach((off, i) => expect(s.slice(off, off + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`));
        // The page content (deflated) carries the quote.
        const m = /stream\n([\s\S]*?)\nendstream/.exec(s)!;
        const content = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
        expect(content).toContain('(Quotation Q-2026-0012)');
        expect(content).toContain('(Widget)');
        expect(content).toContain('Accept this quotation online');
        expect(content).toContain('\\243151.20'); // £151.20 in WinAnsi
    });

    it('prints Western European text, strips accents it lacks and escapes PDF syntax', () => {
        expect([...encodeWinAnsi('Café €5 — “ok”')]).toEqual([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x35, 0x20, 0x97, 0x20, 0x93, 0x6f, 0x6b, 0x94]);
        expect(encodeWinAnsi('Łódź').toString('latin1')).toBe('Lódz');
        expect(encodeWinAnsi('日本').toString('latin1')).toBe('??');
        const pdf = renderQuotePdf(quote({ lines: [{ description: 'Bracket (a) \\ b', quantity: 1, unitPricePence: 1, totalPence: 1 }] }), cfg);
        const s = pdf.toString('latin1');
        const content = zlib.inflateSync(Buffer.from(/stream\n([\s\S]*?)\nendstream/.exec(s)![1], 'latin1')).toString('latin1');
        expect(content).toContain('(Bracket \\(a\\) \\\\ b)');
    });

    it('wraps long text and cuts a word wider than the column', () => {
        expect(wrapText('one two three four five six seven', 60, 10).length).toBeGreaterThan(1);
        const cut = wrapText('x'.repeat(200), 50, 10);
        expect(cut.length).toBeGreaterThan(3);
        expect(cut.join('')).toBe('x'.repeat(200));
    });

    it('paginates long quotes with page numbers', () => {
        const lines = Array.from({ length: 80 }, (_, i) => ({ description: `Line ${i}`, quantity: 1, unitPricePence: 100, totalPence: 100 }));
        const s = renderQuotePdf(quote({ lines }), cfg).toString('latin1');
        const count = Number(/\/Count (\d+)/.exec(s)![1]);
        expect(count).toBeGreaterThan(1);
    });
});

describe('CSV', () => {
    it('neutralises formulas and quotes per RFC 4180', () => {
        expect(csvCell('=HYPERLINK("x")')).toBe(`'=HYPERLINK("x")`);
        expect(csvCell('-5')).toBe(`'-5`);
        expect(csvCell('@SUM')).toBe(`'@SUM`);
        expect(csvLine(['a,b', 'say "hi"', '-12.50', 'line\nbreak'], [2])).toBe('"a,b","say ""hi""",-12.50,"line\nbreak"\r\n');
        expect(csvAmount(-123456)).toBe('-1234.56');
        expect(csvAmount(5)).toBe('0.05');
        expect(csvAmount(null)).toBe('');
    });

    it('report ranges default to the last 90 days and swap a reversed range', () => {
        const r = QuotationProService.range(undefined, undefined, new Date('2026-11-13T15:00:00Z'));
        expect(r.fromDay).toBe('2026-08-16');
        expect(r.toDay).toBe('2026-11-13');
        expect(r.to.toISOString()).toBe('2026-11-14T00:00:00.000Z');
        const s = QuotationProService.range('2026-11-10', '2026-11-01');
        expect([s.fromDay, s.toDay]).toEqual(['2026-11-01', '2026-11-10']);
        expect(QuotationProService.range('junk', '2026-02-30x').fromDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
});

describe('EventBus events and pay-link detection', () => {
    it('publishes the status changes subscribers need, with a quote picture that leaves out the token', () => {
        for (const t of ['requested', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'converted', 'paid', 'cancelled']) expect(PUBLISHED_EVENT_TYPES.has(t)).toBe(true);
        expect(PUBLISHED_EVENT_TYPES.has('comment')).toBe(false);
        const e = eventQuote({ ...quote(), internalNotes: 'secret margin' });
        expect(e).toMatchObject({ id: 12, reference: 'Q-2026-0012', totalPence: 15120, customerEmail: 'ada@example.org' });
        expect(JSON.stringify(e)).not.toContain('aaaaaaaa');
        expect(JSON.stringify(e)).not.toContain('secret margin');
    });

    it('uses the host provider first, and is off without HULO Payments', async () => {
        const host = { create: async () => ({ url: 'https://pay.test/x', ref: 'r1' }) };
        const p = resolvePayLinkProvider(null, host);
        expect(p?.source).toBe('host');
        expect(await p!.create({} as any, { orderCode: 'A', currency: 'GBP', description: 'd' })).toEqual({ url: 'https://pay.test/x', ref: 'r1' });
        expect(resolvePayLinkProvider(null, null)).toBeNull();
        // ModuleRef present but no pay-link service exported: still off, never throws.
        const moduleRef: any = { get: () => { throw new Error('no provider'); } };
        expect(resolvePayLinkProvider(moduleRef, null)).toBeNull();
    });
});
