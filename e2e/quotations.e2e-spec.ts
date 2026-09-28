import { Logger, mergeConfig } from '@vendure/core';
import { createTestEnvironment, registerInitializer, MysqlInitializer, testConfig } from '@vendure/testing';
import { initialData } from '../../../e2e-shared/initial-data';
import { QuotationsPlugin } from '../src/plugin';
import { QuotationService } from '../src/quotation.service';

/**
 * Quotations targets MySQL/MariaDB and PostgreSQL through the SDK's SQL
 * adapter; this suite runs against real MariaDB and is skipped unless
 * credentials are provided via env:
 *   QT_E2E_DB_HOST QT_E2E_DB_PORT QT_E2E_DB_USER QT_E2E_DB_PASS
 */
const DB = process.env.QT_E2E_DB_HOST
    ? { host: process.env.QT_E2E_DB_HOST, port: Number(process.env.QT_E2E_DB_PORT || 3306),
        username: process.env.QT_E2E_DB_USER || 'root', password: process.env.QT_E2E_DB_PASS || '' }
    : null;

const PORT = 3067;
const BASE = `http://localhost:${PORT}`;
const run = DB ? describe : describe.skip;

async function postRequest(body: Record<string, unknown>, headers: Record<string, string> = {}) {
    const res = await fetch(`${BASE}/quotations/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': headers.ip || '203.0.113.7', ...headers },
        body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

run('@huloglobal/vendure-plugin-quotations (MariaDB)', () => {
    registerInitializer('mysql', new MysqlInitializer());
    const config = mergeConfig(testConfig, {
        apiOptions: { port: PORT },
        dbConnectionOptions: {
            type: 'mysql' as const, host: DB!.host, port: DB!.port,
            username: DB!.username, password: DB!.password, database: 'hulo_qt_e2e', synchronize: true,
        },
        plugins: [QuotationsPlugin.init({ publicBaseUrl: BASE, disableCron: true })],
    });
    const { server } = createTestEnvironment(config);
    beforeAll(async () => { await server.init({ initialData, productsCsvPath: '', customerCount: 0 } as any); }, 120_000);
    afterAll(async () => { await server.destroy(); });
    const svc = () => (server as any).app.get(QuotationService) as QuotationService;

    it('catalogue search runs on MariaDB without a search index (live variant tables) and never throws', async () => {
        const warn = jest.spyOn(Logger, 'warn');
        try {
            const rows = await svc().searchVariants(1, 'anything');
            expect(Array.isArray(rows)).toBe(true);
            // A dialect/quoting error is caught inside searchVariants and logged — assert none happened.
            expect(warn.mock.calls.map(c => String(c[0])).filter(m => m.includes('variant search'))).toEqual([]);
        } finally {
            warn.mockRestore();
        }
    });

    it('admin endpoints reject anonymous callers', async () => {
        for (const p of ['config', 'quotes', 'stats', 'meta']) {
            expect([401, 403]).toContain((await fetch(`${BASE}/quotations/${p}`)).status);
        }
    });

    it('a storefront request lands as a requested quote with the message and source', async () => {
        const { status, json } = await postRequest({
            name: 'Jane Buyer', email: 'Jane@Example.co.uk', company: 'Example Ltd', phone: '020 7946 0000',
            message: 'Renewing in November — PO required.', source: 'basket',
            lines: [{ sku: 'NO-SUCH-SKU', description: 'Windows Server 2025 Standard 16-core', quantity: 25 }],
        });
        expect(status).toBe(200);
        expect(json.ok).toBe(true);
        expect(json.reference).toMatch(/^Q-\d{4}-\d{4}$/);

        const list = await svc().listQuotes(null, { status: 'requested' });
        expect(list.totalItems).toBe(1);
        const q = await svc().getQuote(list.items[0].id);
        expect(q.status).toBe('requested');
        expect(q.customerEmail).toBe('jane@example.co.uk');
        expect(q.customerCompany).toBe('Example Ltd');
        expect(q.requestMessage).toContain('Renewing in November');
        expect(q.requestSource).toBe('basket');
        expect(q.lines).toHaveLength(1);
        // Unknown SKU stays a free-text line, unpriced, at the requested quantity.
        expect(q.lines[0].productVariantId).toBeNull();
        expect(q.lines[0].quantity).toBe(25);
        expect(q.lines[0].unitPricePence).toBe(0);
        expect(q.totalPence).toBe(0);
        const events = (q.events || []).map((e: any) => e.type);
        expect(events).toContain('requested');
    });

    it('a request without lines still lands when it carries a message', async () => {
        const { status, json } = await postRequest({ name: 'Sam', email: 'sam@example.org', message: 'Need 10 Office licences', source: 'business' });
        expect(status).toBe(200);
        expect(json.ok).toBe(true);
        const list = await svc().listQuotes(null, { search: 'sam@example.org' });
        expect(list.totalItems).toBe(1);
        const q = await svc().getQuote(list.items[0].id);
        expect(q.lines[0].description).toContain('Need 10 Office licences');
    });

    it('rejects bad input and empty requests', async () => {
        expect((await postRequest({ name: 'X', email: 'not-an-email', message: 'hi' })).status).toBe(400);
        expect((await postRequest({ name: 'X', email: 'x@example.org' })).status).toBe(400);
    });

    it('honeypot submissions look accepted but persist nothing', async () => {
        const before = (await svc().listQuotes(null, {})).totalItems;
        const { status, json } = await postRequest({ name: 'Bot', email: 'bot@example.org', message: 'spam', website: 'https://spam.example' });
        expect(status).toBe(200);
        expect(json.ok).toBe(true);
        expect(json.reference).toBeFalsy();
        expect((await svc().listQuotes(null, {})).totalItems).toBe(before);
    });

    it('requested quotes are editable, count in stats, and can be deleted', async () => {
        const stats = await svc().stats(null);
        expect(stats.requests.open).toBeGreaterThanOrEqual(2);
        const list = await svc().listQuotes(null, { status: 'requested' });
        const q = await svc().getQuote(list.items[0].id);
        const updated = await svc().updateQuote(q.id, {
            ...q, lines: [{ description: 'Priced line', quantity: 2, unitPricePence: 1000 }],
        }, 'e2e-admin');
        expect(updated.status).toBe('requested');
        expect(updated.subTotalPence).toBe(2000);
        await svc().deleteQuote(q.id);
        expect(await svc().getQuote(q.id)).toBeNull();
    });

    it('can be switched off per channel', async () => {
        const cfgs = await svc().getAllConfigs();
        await svc().saveConfig({ ...cfgs[0], acceptRequests: false });
        expect((await svc().getConfig(cfgs[0].channelId)).acceptRequests).toBe(false);
        expect((await postRequest({ name: 'X', email: 'x@example.org', message: 'hello' })).status).toBe(400);
        await svc().saveConfig({ ...cfgs[0], acceptRequests: true });
        expect((await svc().getConfig(cfgs[0].channelId)).acceptRequests).toBe(true);
    });

    it('throttles a chatty client after ten requests an hour', async () => {
        const codes: number[] = [];
        for (let i = 0; i < 12; i++) {
            codes.push((await postRequest({ name: 'Loop', email: `loop${i}@example.org`, message: 'again' }, { ip: '198.51.100.9' })).status);
        }
        // The throttle keys on the real client address (127.0.0.1 here, shared by every test
        // in this file), so earlier requests in the suite already used part of the ten-per-hour budget.
        const ok = codes.filter(c => c === 200).length;
        expect(ok).toBeGreaterThanOrEqual(1);
        expect(ok).toBeLessThanOrEqual(10);
        expect(codes.slice(-2)).toEqual([429, 429]);
    });
});
