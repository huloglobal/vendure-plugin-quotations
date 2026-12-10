// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it, vi } from 'vitest';
import { Permission } from '@vendure/core';

import { QuotationController, channelScope } from './quotation.controller';
import { renderQuotePage, websiteHref, pageAccent } from './templates';

/**
 * `userHasPermissions` only proves a permission on the ACTIVE channel, so an
 * administrator whose role covers one channel could read and change every
 * channel's quotes, customers and install-wide settings (licence key,
 * webhook secret, sales CSV). They are now held to their own channel.
 */

function fakeRes() {
    const res: any = {
        statusCode: 200, body: undefined as unknown,
        setHeader() { return res; }, getHeader() { return undefined; },
        status(code: number) { res.statusCode = code; return res; },
        type() { return res; }, json(body: unknown) { res.body = body; return res; }, send(body: unknown) { res.body = body; return res; },
    };
    return res;
}

const ALL = [Permission.ReadSettings, Permission.UpdateSettings];
/** An admin-API context: `channelCode` is where the role is held, `channelId` the active channel. */
function ctx(channelCode: string, channelId: number, permissions: string[] = ALL): any {
    return {
        channelId,
        activeUserId: 5,
        session: { apiType: 'admin', user: { id: 5, channelPermissions: [{ id: channelId, code: channelCode, permissions }] } },
        userHasPermissions: (needed: string[]) => needed.every(p => permissions.includes(p)),
    };
}
const scoped = () => ctx('licensedock', 2);
const owner = () => ctx('__default_channel__', 1);

function controller() {
    const quotes: Record<number, any> = { 7: { id: 7, channelId: 1, reference: 'Q-1', lines: [] }, 8: { id: 8, channelId: 2, reference: 'Q-2', lines: [] } };
    const service: any = {
        getQuote: vi.fn(async (id: number) => quotes[id] || null),
        quoteUrl: () => 'https://x/quotations/quote/t',
        listQuotes: vi.fn(async () => ({ items: [] })),
        stats: vi.fn(async () => ({})),
        searchCustomers: vi.fn(async () => []),
        getAllConfigs: vi.fn(async () => [{ channelId: 1 }, { channelId: 2 }]),
        saveConfig: vi.fn(async () => undefined),
        createQuote: vi.fn(async (ch: number) => ({ id: 9, channelId: ch })),
        cancelQuote: vi.fn(async () => ({ ok: true })),
        saveStoredLicenceKey: vi.fn(),
    };
    const pro: any = {
        settings: async () => ({ webhooks: [{ id: 'h' }] }),
        webhookSecret: vi.fn(async () => 'whsec'),
        pendingApprovals: async () => [{ id: 7, channelId: 1 }, { id: 8, channelId: 2 }],
        reportCsv: vi.fn(async () => 'csv'),
    };
    const payments: any = { available: () => false, payLinkProvider: () => null };
    return { c: new QuotationController(service, pro, payments), service, pro };
}

describe('Quotations admin channel scope', () => {
    it('scope: default-channel role = every channel, any other role = the active channel only', () => {
        expect(channelScope(owner())).toBeNull();
        expect(channelScope(scoped())).toEqual([2]);
    });

    it('a channel-scoped admin cannot read, change or cancel another channel\'s quote', async () => {
        const { c, service } = controller();
        let res = fakeRes(); await c.get(scoped(), res, '7');
        expect(res.statusCode).toBe(404);
        res = fakeRes(); await c.cancel(scoped(), res, '7');
        expect(res.statusCode).toBe(404);
        expect(service.cancelQuote).not.toHaveBeenCalled();
        res = fakeRes(); await c.get(scoped(), res, '8');
        expect(res.statusCode).toBe(200);
        res = fakeRes(); await c.get(owner(), res, '7');
        expect(res.statusCode).toBe(200);
    });

    it('lists, stats and customer search are held to the caller\'s channel', async () => {
        const { c, service } = controller();
        await c.list(scoped(), fakeRes(), {});
        expect(service.listQuotes.mock.calls[0][0]).toBe(2);
        const res = fakeRes(); await c.list(scoped(), res, { channelId: '1' });
        expect(res.statusCode).toBe(403);
        await c.list(owner(), fakeRes(), {});
        expect(service.listQuotes.mock.calls[1][0]).toBeNull();
        await c.stats(scoped(), fakeRes(), undefined);
        expect(service.stats).toHaveBeenCalledWith(2);
        await c.customers(scoped(), fakeRes(), 'ada');
        expect(service.searchCustomers).toHaveBeenCalledWith('ada', 2);
        await c.customers(owner(), fakeRes(), 'ada');
        expect(service.searchCustomers).toHaveBeenLastCalledWith('ada', null);
    });

    it('config: only the caller\'s channels are listed or saved', async () => {
        const { c, service } = controller();
        let res = fakeRes(); await c.getConfig(scoped(), res);
        expect(res.body).toEqual([{ channelId: 2 }]);
        res = fakeRes(); await c.saveConfig(scoped(), res, { channelId: 1 });
        expect(res.statusCode).toBe(403);
        expect(service.saveConfig).not.toHaveBeenCalled();
        res = fakeRes(); await c.saveConfig(scoped(), res, { channelId: 2 });
        expect(res.statusCode).toBe(200);
    });

    it('new quotes land on the caller\'s channel only', async () => {
        const { c, service } = controller();
        let res = fakeRes(); await c.create(scoped(), res, { channelId: 1 });
        expect(res.statusCode).toBe(403);
        res = fakeRes(); await c.create(scoped(), res, {});
        expect(service.createQuote.mock.calls[0][0]).toBe(2);
    });

    it('install-wide settings, the webhook secret and the sales CSV need a default-channel role', async () => {
        const { c, service, pro } = controller();
        let res = fakeRes(); await c.licenceActivate(scoped(), res, { key: 'x' });
        expect(res.statusCode).toBe(403);
        expect(service.saveStoredLicenceKey).not.toHaveBeenCalled();
        res = fakeRes(); await c.salesCsv(scoped(), res, undefined, undefined);
        expect(res.statusCode).toBe(403);
        expect(pro.reportCsv).not.toHaveBeenCalled();
        res = fakeRes(); await c.proSettings(scoped(), res);
        expect((res.body as any).webhookSecret).toBeNull();
        res = fakeRes(); await c.proSettings(owner(), res);
        expect((res.body as any).webhookSecret).toBe('whsec');
        res = fakeRes(); await c.pendingApprovals(scoped(), res);
        expect((res.body as any).items.map((i: any) => i.id)).toEqual([8]);
    });

    it('the one-click update needs SuperAdmin', async () => {
        const { c } = controller();
        const res = fakeRes(); await c.updateRun(owner(), res, { version: '1.0.0' });
        expect(res.statusCode).toBe(403);
    });
});

describe('public quote page: store settings that reach markup', () => {
    const q = { reference: 'Q-1', status: 'viewed', currency: 'GBP', lines: [], createdAt: new Date(), validUntil: '2099-01-01', totalPence: 0, subTotalPence: 0, vatPence: 0 };
    it('a javascript: website or logo is not rendered as a link or image', () => {
        const html = renderQuotePage(q, { businessName: 'Shop', websiteUrl: 'javascript:alert(document.cookie)', logoUrl: 'javascript:x' } as any);
        expect(html).not.toContain('javascript:');
        expect(html).toContain('<span class="biz">Shop</span>');
    });
    it('a bare domain still links (https://), http(s) kept', () => {
        expect(websiteHref('shop.example.com')).toBe('https://shop.example.com');
        expect(websiteHref('https://shop.example.com/a')).toBe('https://shop.example.com/a');
        expect(websiteHref('data:text/html,x')).toBe('');
        expect(websiteHref('//evil.example')).toBe('');
    });
    it('the accent colour cannot break out of its CSS declaration', () => {
        expect(pageAccent('red;} body{background:url(https://evil/)}')).toBe('#1d4ed8');
        const html = renderQuotePage(q, { accentColor: 'red;}*{content:"pwned"' } as any);
        expect(html).not.toContain('pwned');
        expect(pageAccent('#AbC')).toBe('#AbC');
    });
});
