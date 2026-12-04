// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { beforeEach, describe, expect, it } from 'vitest';
import { QuotationService } from '../src/quotation.service';

/**
 * The usage figures, set-up checklist and weekly report run on a fake
 * connection here: every SQL the service issues is routed by shape, so
 * the tests pin the key names, the period maths and the recipient order
 * without a database.
 */
interface Fake {
    prefs: Map<string, string>;
    configs: any[];
    sentRows: any[];
    requestRows: any[];
    statRow: any;
    calls: { sql: string; params?: any[] }[];
    failStats?: boolean;
    /** value won per currency (GROUP BY currency); defaults to the stat row's GBP figure */
    wonRows?: any[];
}

function makeService(f: Fake, opts: { smtp?: boolean; publicBaseUrl?: string } = {}) {
    const query = async (sql: string, params?: any[]) => {
        f.calls.push({ sql, params });
        const s = sql.replace(/\s+/g, ' ').trim();
        if (/^CREATE TABLE/i.test(s)) return [];
        if (/hulo_plugin_prefs/.test(s)) {
            if (/^SELECT prefKey, prefValue/.test(s)) return [...f.prefs].map(([prefKey, prefValue]) => ({ prefKey, prefValue }));
            if (/^SELECT prefValue/.test(s)) { const v = f.prefs.get(params![1]); return v === undefined ? [] : [{ prefValue: v }]; }
            if (/^INSERT IGNORE INTO/.test(s)) { if (f.prefs.has(params![1])) return { affectedRows: 0 }; f.prefs.set(params![1], params![2]); return { affectedRows: 1 }; }
            if (/^INSERT INTO/.test(s)) { f.prefs.set(params![1], params![2]); return { affectedRows: 1 }; }
            if (/^UPDATE hulo_plugin_prefs SET prefValue/.test(s)) {
                if (f.prefs.get(params![2]) !== params![3]) return { affectedRows: 0 };
                f.prefs.set(params![2], params![0]); return { affectedRows: 1 };
            }
            if (/^DELETE/.test(s)) { f.prefs.delete(params![1]); return { affectedRows: 1 }; }
            return [];
        }
        if (/FROM quotation_config/.test(s)) return f.configs;
        if (/FROM quotation WHERE sentAt IS NOT NULL LIMIT 1/.test(s)) return f.sentRows;
        if (/FROM quotation WHERE requestedAt IS NOT NULL LIMIT 1/.test(s)) return f.requestRows;
        if (/SUM\(CASE WHEN createdAt >= \?/.test(s)) { if (f.failStats) throw new Error('boom'); return [f.statRow]; }
        if (/SELECT currency, SUM\(totalPence\) AS value FROM quotation WHERE respondedAt/.test(s)) {
            return f.wonRows ?? (f.statRow?.wonPence ? [{ currency: 'GBP', value: f.statRow.wonPence }] : []);
        }
        return [];
    };
    const connection = { rawConnection: { options: { type: 'mysql' }, query } };
    const channelService = { getDefaultChannel: async () => ({ id: 1, code: 'default' }) };
    const svc = new QuotationService(connection as any, channelService as any, {} as any);
    svc.setOptions({
        publicBaseUrl: opts.publicBaseUrl,
        smtp: opts.smtp ? { host: 'smtp.example.test', port: 587, user: 'u', pass: 'p', from: 'quotes@example.test' } : undefined,
    });
    return svc;
}

const STAT_ROW = { created: 12, sent: 10, sentWon: 4, accepted: 3, wonPence: 123456, requests: 2 };

describe('usage figures', () => {
    let f: Fake;
    beforeEach(() => { f = { prefs: new Map(), configs: [], sentRows: [], requestRows: [], statRow: STAT_ROW, calls: [] }; delete process.env.SMTP_SERVER; });

    it('periodStats maps the row to the stable keys and computes the win rate on quotes sent', async () => {
        const svc = makeService(f);
        const from = new Date('2026-10-01T00:00:00Z'); const to = new Date('2026-10-08T00:00:00Z');
        const s = await svc.periodStats(from, to);
        expect(s).toEqual({ quotesCreated: 12, quotesSent: 10, quotesAccepted: 3, valueWonPence: 123456, requestsReceived: 2, winRatePct: 40 });
        const call = f.calls.find(c => /SUM\(CASE WHEN createdAt/.test(c.sql))!;
        expect(call.params).toHaveLength(14);
        expect(call.params![0]).toBe(from); expect(call.params![1]).toBe(to); expect(call.params![13]).toBe(from);
        // B5: the won value is summed in the store's main currency only.
        expect(call.params![10]).toBe('GBP');
        expect(call.sql).toMatch(/AND currency = \? THEN totalPence/);
    });

    it('evalStats covers the last 30 days and is fail-soft', async () => {
        const svc = makeService(f);
        await svc.evalStats();
        const [from, to] = f.calls.find(c => /SUM\(CASE WHEN createdAt/.test(c.sql))!.params as Date[];
        expect(Math.round((to.getTime() - from.getTime()) / 86_400_000)).toBe(30);
        f.failStats = true;
        expect(await svc.evalStats()).toEqual({});
    });

    it('recentStats formats the top three non-zero figures', async () => {
        const svc = makeService(f);
        f.statRow = { created: 0, sent: 2, sentWon: 1, accepted: 1, wonPence: 250000, requests: 0 };
        expect(await svc.recentStats()).toEqual([
            { label: 'quotes sent', value: '2' },
            { label: 'quotes accepted', value: '1' },
            { label: 'won from accepted quotes', value: '£2,500.00' },
        ]);
    });

    it('widgetStats returns three labelled 7-day figures', async () => {
        const svc = makeService(f);
        const w = await svc.widgetStats();
        expect(w.map(x => x.label)).toEqual(['Quotes sent', 'Accepted', 'Value won']);
        expect(w[2].value).toBe('£1,234.56');
    });
});

describe('set-up checklist', () => {
    let f: Fake;
    beforeEach(() => { f = { prefs: new Map(), configs: [], sentRows: [], requestRows: [], statRow: STAT_ROW, calls: [] }; delete process.env.SMTP_SERVER; });

    it('reports real state: nothing configured → nothing done', async () => {
        const { items, complete } = await makeService(f).setupChecklist();
        expect(items.map(i => i.key)).toEqual(['smtp', 'contact', 'branding', 'requests', 'firstSend']);
        expect(items.every(i => !i.done)).toBe(true);
        expect(complete).toBe(false);
        expect(items.find(i => i.key === 'requests')!.dismissible).toBe(true);
    });

    it('flips items on SMTP options, channel config, a sent quote and a dismissal', async () => {
        f.configs = [{ channelId: 1, businessName: 'ELITE', logoUrl: '', replyTo: '', notifyEmail: 'sales@example.test' }];
        f.sentRows = [{ id: 7 }];
        const svc = makeService(f, { smtp: true, publicBaseUrl: 'https://shop.example.test/' });
        let r = await svc.setupChecklist();
        const done = (k: string) => r.items.find(i => i.key === k)!.done;
        expect([done('smtp'), done('contact'), done('branding'), done('requests'), done('firstSend')]).toEqual([true, true, true, false, true]);
        expect(r.items.find(i => i.key === 'contact')!.url).toBe('https://shop.example.test/admin/extensions/quotations');
        expect(await svc.dismissSetupItem('firstSend')).toBe(false);
        expect(await svc.dismissSetupItem('requests')).toBe(true);
        expect(f.prefs.get('setup.requests.dismissed')).toBe('1');
        r = await svc.setupChecklist();
        expect(r.complete).toBe(true);
    });
});

describe('weekly report', () => {
    let f: Fake;
    beforeEach(() => { f = { prefs: new Map(), configs: [], sentRows: [], requestRows: [], statRow: STAT_ROW, calls: [] }; delete process.env.SMTP_SERVER; });

    const hooks = (tier: 'paid' | 'trial' | 'free', customer?: string) => ({
        tier: () => tier,
        licence: () => (customer ? { valid: true, payload: { customer, plan: 'annual', pluginId: 'vendure-plugin-quotations', exp: 4_000_000_000 } } : null) as any,
        evalState: () => null,
    });

    it('composes the report from the period figures with tips from the undone items', async () => {
        f.configs = [{ channelId: 1, businessName: 'ELITE', logoUrl: '', replyTo: '', notifyEmail: '' }];
        const svc = makeService(f, { publicBaseUrl: 'https://shop.example.test' });
        svc.initDigest(hooks('trial'));
        const mail = await svc.digestPreview();
        expect(mail.subject).toBe('Quotations: 12 quotes created last week');
        expect(mail.text).toContain('Hi ELITE team,');
        expect(mail.text).toContain('£1,234.56 won from accepted quotes');
        expect(mail.text).toContain('Next steps:');
        expect(mail.text).toContain('Connect an email server');
        expect(mail.text).toContain('Follow-up sequences');
        expect(mail.text).not.toContain('Send quotes and chasers by email');
        expect(mail.text).toContain('https://shop.example.test/admin/extensions/quotations');
        expect(mail.html).toContain('Included in your evaluation');
        // Two period queries: this week and the week before.
        const periods = f.calls.filter(c => /SUM\(CASE WHEN createdAt/.test(c.sql));
        expect(periods).toHaveLength(2);
        const [thisFrom, thisTo] = periods[0].params as Date[];
        const [prevFrom, prevTo] = periods[1].params as Date[];
        expect(prevTo.getTime()).toBe(thisFrom.getTime());
        expect(thisTo.getTime() - thisFrom.getTime()).toBe(prevTo.getTime() - prevFrom.getTime());
    });

    it('default recipient: channel notify address, then reply-to, then licence customer, then the trial lead', async () => {
        const svc = makeService(f);
        const digest = svc.initDigest(hooks('paid', 'owner@example.test'));
        expect((await digest.settings()).defaultRecipient).toBe('owner@example.test');
        f.configs = [{ channelId: 1, replyTo: 'Replies@example.test', notifyEmail: '' }, { channelId: 2, replyTo: '', notifyEmail: 'sales@example.test' }];
        expect((await digest.settings()).defaultRecipient).toBe('sales@example.test');
        f.configs = [{ channelId: 1, replyTo: 'Replies@example.test', notifyEmail: '' }];
        expect((await digest.settings()).defaultRecipient).toBe('replies@example.test');
        f.configs = [];
        const lead = svc.initDigest(hooks('free')); // same instance, hooks replaced: no licence customer any more
        expect((await lead.settings()).defaultRecipient).toBeNull();
        await svc.prefs.set('eval.leadEmail', 'lead@example.test');
        expect((await lead.settings()).defaultRecipient).toBe('lead@example.test');
    });

    it('rejects an invalid recipient and sending without SMTP reports a reason instead of throwing', async () => {
        const svc = makeService(f);
        const digest = svc.initDigest(hooks('free'));
        await expect(digest.updateSettings({ recipient: 'not-an-email' })).rejects.toThrow('valid email');
        const r = await digest.sendNow('ops@example.test');
        expect(r.sent).toBe(false);
        expect(r.reason).toMatch(/SMTP is not configured/);
    });
});

describe('B5: money per currency', () => {
    let f: Fake;
    beforeEach(() => { f = { prefs: new Map(), configs: [], sentRows: [], requestRows: [], statRow: STAT_ROW, calls: [] }; delete process.env.SMTP_SERVER; });

    it('the weekly report lists value won per currency and never adds currencies together', async () => {
        f.configs = [{ channelId: 1, businessName: 'ELITE', logoUrl: '', replyTo: '', notifyEmail: '' }];
        f.wonRows = [{ currency: 'EUR', value: 50000 }, { currency: 'GBP', value: 123456 }];
        const svc = makeService(f, { publicBaseUrl: 'https://shop.example.test' });
        svc.initDigest({ tier: () => 'paid', licence: () => null, evalState: () => null });
        const mail = await svc.digestPreview();
        expect(mail.text).toContain('€500.00 + £1234.56 won from accepted quotes');
        expect(mail.text).not.toContain('£1,734.56');
    });

    it('the widget shows each currency', async () => {
        f.wonRows = [{ currency: 'USD', value: 1000 }, { currency: 'GBP', value: 2000 }];
        const w = await makeService(f).widgetStats();
        expect(w[2]).toEqual({ label: 'Value won', value: '£20.00 + $10.00' });
    });

    it('a single non-GBP currency is shown in that currency', async () => {
        f.wonRows = [{ currency: 'EUR', value: 99900 }];
        const w = await makeService(f).widgetStats();
        expect(w[2].value).toBe('€999.00');
    });

    it('stats() reports the pipeline, every status and the 30-day value won per currency', async () => {
        const rows = [
            { status: 'sent', currency: 'GBP', n: 2, value: 1000 }, { status: 'sent', currency: 'EUR', n: 1, value: 700 },
            { status: 'viewed', currency: 'GBP', n: 1, value: 500 }, { status: 'accepted', currency: 'USD', n: 1, value: 300 },
        ];
        const query = async (sql: string) => {
            const t = sql.replace(/\s+/g, ' ');
            if (/GROUP BY status, currency/.test(t)) return rows;
            if (/GROUP BY currency/.test(t)) return [{ currency: 'USD', n: 1, value: 300 }, { currency: 'GBP', n: 2, value: 900 }];
            if (/AS sent, SUM/.test(t)) return [{ sent: 4, won: 1 }];
            return [{}];
        };
        const svc = new QuotationService({ rawConnection: { options: { type: 'mysql' }, query } } as any, {} as any, {} as any);
        const st = await svc.stats(null);
        expect(st.pipelineByCurrency).toEqual({ EUR: 700, GBP: 1500 });
        expect(st.byStatus.find((b: any) => b.status === 'sent')).toEqual({ status: 'sent', n: 3, valueByCurrency: { EUR: 700, GBP: 1000 } });
        expect(st.last30.valueWonByCurrency).toEqual({ GBP: 900, USD: 300 });
        expect(st.last30.accepted).toBe(3);
        expect(st.last30.winRate).toBe(25);
    });
});

describe('weekly report is premium (decision 3)', () => {
    it('the scheduler does nothing without premium and does not move the weekly clock', async () => {
        const f: Fake = { prefs: new Map(), configs: [{ channelId: 1, notifyEmail: 'sales@example.test' }], sentRows: [], requestRows: [], statRow: STAT_ROW, calls: [] };
        const svc = makeService(f, { smtp: true });
        let premium = false;
        svc.setPremiumCheck(() => premium);
        const sent: string[] = [];
        (svc as any).sendDigest = async (to: string) => { sent.push(to); };
        const digest = svc.initDigest({ tier: () => 'free', licence: () => null, evalState: () => null });
        const monday = new Date('2026-11-16T09:00:00');
        expect(await digest.tick(monday)).toBe(false);
        expect(f.prefs.has('digest.lastSentAt')).toBe(false);
        premium = true;
        expect(await digest.tick(monday)).toBe(true);
        expect(sent).toEqual(['sales@example.test']);
    });
});

