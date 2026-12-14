// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { afterEach, describe, expect, it, vi } from 'vitest';

import { QuotationController } from './quotation.controller';
import { QuotationsPlugin } from './plugin';

/**
 * The customer quote page (its address carries the quote's secret token)
 * and the admin previews must tell browsers, proxies and CDNs not to keep
 * a copy, on every answer including the refusals.
 */

/** Just enough of an Express response to see what a handler answered. */
function fakeRes() {
    const headers: Record<string, string> = {};
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        setHeader(name: string, value: string | number) { headers[name.toLowerCase()] = String(value); return res; },
        getHeader(name: string) { return headers[name.toLowerCase()]; },
        status(code: number) { res.statusCode = code; return res; },
        type(type: string) { headers['content-type'] = type; return res; },
        json(body: unknown) { res.body = body; return res; },
        send(body: unknown) { res.body = body; return res; },
    };
    return { res, headers };
}

const quote = {
    id: 7, channelId: 1, reference: 'Q-2026-0007', status: 'viewed', currency: 'GBP',
    customerName: 'Ada Lovelace', customerCompany: 'Analytical Ltd', createdAt: '2026-11-01T10:00:00Z',
    validUntil: '2099-12-31T00:00:00Z', subTotalPence: 10000, discountPence: 0, vatRate: 20, vatPence: 2000, totalPence: 12000,
    lines: [{ description: 'Consulting day', quantity: 1, unitPricePence: 10000, lineDiscountPercent: 0, totalPence: 10000 }],
};

function controller() {
    const service: any = {
        markViewed: async (token: string) => (token === 'good-token' ? { ...quote } : null),
        respond: async () => ({ ok: true, quote: { ...quote, status: 'accepted', acceptedBy: 'Ada Lovelace' } }),
        getQuoteByToken: async () => null,
        getConfig: async () => ({ accentColor: '#1d4ed8' }),
        digestPreview: async () => ({ html: '<!doctype html><title>Quotations weekly report</title>' }),
        previewEmail: async (id: number) => (id === 7 ? { ok: true, html: '<!doctype html><title>Your quotation Q-2026-0007</title>' } : { ok: false, reason: 'Quote not found' }),
        pageExtras: async () => ({ pdfUrl: 'https://shop.example.test/quotations/quote/good-token/pdf' }),
        partNumberDisplay: () => ({ label: 'Part no.', hideSku: false }),
    };
    return new QuotationController(service, {} as any, { available: () => false } as any);
}

/** An admin's request context; `allowed: false` is an administrator without ReadSettings. */
const ctx = (allowed = true): any => ({
    channelId: 1, activeUserId: 1, userHasPermissions: () => allowed,
    // A role on the default channel: every channel's quotes and the install-wide settings.
    session: { apiType: 'admin', user: { channelPermissions: [{ code: '__default_channel__', permissions: allowed ? ['SuperAdmin'] : [] }] } },
});

describe('GET /quotations/quote/:token (customer page)', () => {
    it('sends the quote page with Cache-Control: private, no-store', async () => {
        const { res, headers } = fakeRes();
        await controller().publicQuote({ ip: '203.0.113.1' } as any, 'good-token', res);
        expect(res.statusCode).toBe(200);
        expect(String(res.body)).toContain('Q-2026-0007');
        expect(String(res.body)).toContain('Download PDF');
        expect(headers['cache-control']).toBe('private, no-store');
    });

    it('sends it on the not-found page too', async () => {
        const { res, headers } = fakeRes();
        await controller().publicQuote({ ip: '203.0.113.1' } as any, 'unknown-token', res);
        expect(res.statusCode).toBe(404);
        expect(headers['cache-control']).toBe('private, no-store');
    });
});

describe('POST /quotations/quote/:token (accept or decline)', () => {
    it('sends the confirmation page with Cache-Control: private, no-store', async () => {
        const { res, headers } = fakeRes();
        await controller().publicRespond({ ip: '203.0.113.1' } as any, 'good-token', { action: 'accept', name: 'Ada Lovelace', v: 'x' }, res);
        expect(res.statusCode).toBe(200);
        expect(String(res.body)).toContain('your acceptance has been recorded');
        expect(headers['cache-control']).toBe('private, no-store');
    });
});

describe('public quote routes are rate limited per client', () => {
    it('answers 429 (still private, no-store) once a client exceeds the accept/decline limit', async () => {
        const c = controller();
        let last: any = null;
        for (let i = 0; i < 21; i++) {
            const { res } = fakeRes();
            await c.publicRespond({ ip: '198.51.100.20' } as any, 'unknown-token', { action: 'decline' }, res);
            last = res;
        }
        expect(last.statusCode).toBe(429);
        const { res, headers } = fakeRes();
        await c.publicRespond({ ip: '198.51.100.21' } as any, 'unknown-token', { action: 'decline' }, res);
        expect(res.statusCode).not.toBe(429);
        expect(headers['cache-control']).toBe('private, no-store');
    });
});

describe('GET /quotations/digest/preview', () => {
    afterEach(() => vi.restoreAllMocks());

    it('sends the weekly report preview with Cache-Control: private, no-store', async () => {
        vi.spyOn(QuotationsPlugin, 'hasPremiumAccess').mockReturnValue(true);
        const { res, headers } = fakeRes();
        await controller().digestPreview(ctx(), res);
        expect(res.statusCode).toBe(200);
        expect(String(res.body)).toContain('weekly report');
        expect(headers['cache-control']).toBe('private, no-store');
    });

    it('sends it when the admin may not read settings', async () => {
        const { res, headers } = fakeRes();
        await controller().digestPreview(ctx(false), res);
        expect(res.statusCode).toBe(403);
        expect(headers['cache-control']).toBe('private, no-store');
    });

    it('is premium: without a licence or evaluation it answers 402 (still not stored)', async () => {
        vi.spyOn(QuotationsPlugin, 'hasPremiumAccess').mockReturnValue(false);
        const { res, headers } = fakeRes();
        await controller().digestPreview(ctx(), res);
        expect(res.statusCode).toBe(402);
        expect(headers['cache-control']).toBe('private, no-store');
    });
});

describe('GET /quotations/quotes/:id/preview', () => {
    it('sends the e-mail preview with Cache-Control: private, no-store', async () => {
        const { res, headers } = fakeRes();
        await controller().preview(ctx(), res, '7');
        expect(res.statusCode).toBe(200);
        expect(String(res.body)).toContain('Q-2026-0007');
        expect(headers['cache-control']).toBe('private, no-store');
    });

    it('sends it on the refusals too (unknown quote, no permission)', async () => {
        const missing = fakeRes();
        await controller().preview(ctx(), missing.res, '999');
        expect(missing.res.statusCode).toBe(404);
        expect(missing.headers['cache-control']).toBe('private, no-store');

        const forbidden = fakeRes();
        await controller().preview(ctx(false), forbidden.res, '7');
        expect(forbidden.res.statusCode).toBe(403);
        expect(forbidden.headers['cache-control']).toBe('private, no-store');
    });
});
