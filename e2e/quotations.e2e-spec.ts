import { Logger, mergeConfig, RequestContextService, TransactionalConnection, User } from '@vendure/core';
import gql from 'graphql-tag';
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
        plugins: [QuotationsPlugin.init({
            publicBaseUrl: BASE, disableCron: true,
            // Never reaches a server: the transport is replaced by a recorder below.
            smtp: { host: 'smtp.invalid', port: 587, user: 'e2e', pass: 'e2e', from: 'quotes@example.test' },
        })],
    });
    const { server, adminClient } = createTestEnvironment(config);
    const mails: any[] = [];
    beforeAll(async () => {
        await server.init({ initialData, productsCsvPath: '', customerCount: 0 } as any);
        (svc() as any).transporter = () => ({ sendMail: async (m: any) => { mails.push(m); } });
    }, 120_000);
    afterAll(async () => { await server.destroy(); });
    const svc = () => (server as any).app.get(QuotationService) as QuotationService;
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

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

    // ── Security / correctness regressions (2026-11-03 review) ─────────
    it('SEC: the request acknowledgement carries no requester-written text and goes once per recipient per day', async () => {
        (svc() as any).requestHits.clear();
        const target = 'spam-target@example.org';
        const r = await postRequest({
            email: target, name: 'Claim your prize at http://evil.example/win',
            lines: [{ description: 'URGENT: your account is locked, verify at http://evil.example/login', quantity: 1 }],
        });
        expect(r.status).toBe(200);
        for (let i = 0; i < 20 && !mails.some(m => m.to === target); i++) await sleep(50);
        const ack = mails.find(m => m.to === target);
        expect(ack).toBeTruthy();
        expect(ack.text).toContain(r.json.reference);
        expect(ack.text).not.toContain('evil.example');
        expect(ack.text).not.toContain('Claim your prize');
        expect(ack.text).not.toContain('URGENT');
        // A second (and third) request to the same address is recorded but not acknowledged again.
        expect((await postRequest({ email: target, name: 'Again', message: 'visit http://evil.example/2' })).status).toBe(200);
        expect((await postRequest({ email: target.toUpperCase(), name: 'Again', message: 'visit http://evil.example/3' })).status).toBe(200);
        await sleep(300);
        expect(mails.filter(m => String(m.to).toLowerCase() === target)).toHaveLength(1);
    });

    async function postForm(token: string, body: Record<string, string>) {
        const res = await fetch(`${BASE}/quotations/quote/${token}`, {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams(body).toString(),
        });
        return { status: res.status, html: await res.text() };
    }
    const versionOf = (html: string) => /name="v" value="([^"]+)"/.exec(html)?.[1] || '';

    it('SEC: an acceptance is bound to the version of the quote the customer was shown', async () => {
        const q = await svc().createQuote(1, {
            customerName: 'Vic Tim', customerEmail: 'vic@example.org',
            lines: [{ description: 'Consulting', quantity: 1, unitPricePence: 10_000 }],
        } as any, 'e2e');
        expect((await svc().sendQuote(q.id, 'e2e')).ok).toBe(true);
        const shown = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
        const v1 = versionOf(shown);
        // The quote is repriced after the customer opened it.
        await svc().updateQuote(q.id, { ...q, lines: [{ description: 'Consulting', quantity: 1, unitPricePence: 90_000 }] } as any, 'e2e');
        await postForm(q.token, { action: 'accept', name: 'Vic Tim', v: v1 });
        expect((await svc().getQuote(q.id)).status).toBe('viewed');
        await postForm(q.token, { action: 'accept', name: 'Vic Tim' });
        expect((await svc().getQuote(q.id)).status).toBe('viewed');
        // Accepting from the current page works and records the current total.
        const v2 = versionOf(await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text());
        expect(v2).toBeTruthy();
        expect(v2).not.toBe(v1);
        const ok = await postForm(q.token, { action: 'accept', name: 'Vic Tim', v: v2 });
        expect(ok.html).toContain('your acceptance has been recorded');
        const after = await svc().getQuote(q.id);
        expect(after.status).toBe('accepted');
        expect(after.totalPence).toBe(108_000);
    });

    it('a decline does not need the version', async () => {
        const q = await svc().createQuote(1, { customerName: 'D', customerEmail: 'd@example.org', lines: [{ description: 'x', quantity: 1, unitPricePence: 100 }] } as any, 'e2e');
        await svc().sendQuote(q.id, 'e2e');
        await postForm(q.token, { action: 'decline' });
        expect((await svc().getQuote(q.id)).status).toBe('declined');
    });

    it('quote numbers stay unique and consecutive under concurrent creates', async () => {
        const qs = await Promise.all(Array.from({ length: 12 }, (_, i) => svc().createQuote(1, {
            customerName: `N${i}`, lines: [{ description: 'x', quantity: 1, unitPricePence: 100 }],
        } as any, 'e2e')));
        const nums = qs.map(q => Number(String(q.reference).split('-').pop())).sort((a, b) => a - b);
        expect(new Set(nums).size).toBe(12);
        expect(nums[11] - nums[0]).toBe(11);
    });

    // ── Conversion to a draft order ────────────────────────────────────
    // testConfig encodes GraphQL ids as "T_<n>"; the plugin works with database ids.
    const dbId = (id: string) => Number(String(id).replace(/^T_/, ''));
    let variantId = '';
    let secondChannel: { id: string; token: string } | null = null;
    async function catalogue() {
        if (variantId) return;
        await adminClient.asSuperAdmin();
        const { createTaxCategory } = await adminClient.query(gql`mutation { createTaxCategory(input: { name: "Standard", isDefault: true }) { id } }`);
        const { zones } = await adminClient.query(gql`{ zones { items { id name } } }`);
        const gb = zones.items.find((z: any) => z.name === 'GB');
        await adminClient.query(gql`mutation ($c: ID!, $z: ID!) { createTaxRate(input: { name: "UK VAT", enabled: true, value: 20, categoryId: $c, zoneId: $z }) { id } }`, { c: createTaxCategory.id, z: gb.id });
        const { createProduct } = await adminClient.query(gql`mutation {
            createProduct(input: { enabled: true, translations: [{ languageCode: en, name: "Office licence", slug: "qt-office", description: "" }] }) { id } }`);
        const { createProductVariants } = await adminClient.query(gql`mutation ($p: ID!, $c: ID!) {
            createProductVariants(input: [{ productId: $p, sku: "QT-OFFICE", price: 10000, taxCategoryId: $c, trackInventory: FALSE, translations: [{ languageCode: en, name: "Office licence" }] }]) { id } }`,
            { p: createProduct.id, c: createTaxCategory.id });
        variantId = createProductVariants[0].id;
        const { createChannel } = await adminClient.query(gql`mutation ($z: ID!) {
            createChannel(input: { code: "second", token: "qt-second", defaultLanguageCode: en, pricesIncludeTax: false,
                defaultCurrencyCode: GBP, defaultTaxZoneId: $z, defaultShippingZoneId: $z }) { ... on Channel { id token } } }`, { z: gb.id });
        secondChannel = createChannel;
        await adminClient.query(gql`mutation ($p: ID!, $ch: ID!) { assignProductsToChannel(input: { productIds: [$p], channelId: $ch, priceFactor: 1 }) { id } }`,
            { p: createProduct.id, ch: createChannel.id });
    }
    async function adminCtx() {
        const user = await server.app.get(TransactionalConnection).rawConnection.getRepository(User)
            .findOne({ where: { identifier: 'superadmin' }, relations: ['roles', 'roles.channels'] });
        return server.app.get(RequestContextService).create({ apiType: 'admin', user: user! });
    }
    async function acceptedQuote(channelId: number, currency: string) {
        const q = await svc().createQuote(channelId, {
            customerName: 'Buyer', customerEmail: 'buyer@example.org', vatRate: 20, currency,
            lines: [
                { productVariantId: dbId(variantId), description: 'Office licence', quantity: 1, unitPricePence: 9_000 },
                { description: 'Installation (free text)', quantity: 1, unitPricePence: 5_000 },
            ],
        } as any, 'e2e');
        await svc().sendQuote(q.id, 'e2e');
        const v = versionOf(await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text());
        await postForm(q.token, { action: 'accept', name: 'Buyer', v });
        const accepted = await svc().getQuote(q.id);
        expect(accepted.status).toBe('accepted');
        return accepted;
    }
    async function orderRow(id: number) {
        const db = server.app.get(TransactionalConnection).rawConnection;
        const [o] = await db.query('SELECT `subTotal`, `subTotalWithTax`, `currencyCode` FROM `order` WHERE id = ?', [id]);
        const surcharges = await db.query('SELECT `listPrice`, `listPriceIncludesTax`, `taxLines` FROM surcharge WHERE `orderId` = ?', [id]);
        const channels = (await db.query('SELECT `channelId` FROM order_channels_channel WHERE `orderId` = ?', [id])).map((r: any) => Number(r.channelId));
        return { o, surcharges, channels };
    }

    it('an accepted quote converts to a draft order at the exact total, with the VAT split intact', async () => {
        await catalogue();
        const q = await acceptedQuote(1, 'USD'); // testConfig's default channel sells in USD
        expect(q.subTotalPence).toBe(14_000);
        expect(q.vatPence).toBe(2_800);
        expect(q.totalPence).toBe(16_800);
        const ctx = await adminCtx();
        const res = await svc().convertToDraftOrder(ctx, q.id, 'e2e');
        expect(res).toMatchObject({ ok: true });
        const order: any = await (server.app.get(QuotationService) as any).orderService.findOne(ctx, res.orderId);
        expect(order.totalWithTax).toBe(q.totalPence);
        expect(order.total).toBe(q.subTotalPence - q.discountPence);
        expect(order.totalWithTax - order.total).toBe(q.vatPence);
        expect((await svc().getQuote(q.id)).status).toBe('converted');
        // A second conversion is refused.
        expect((await svc().convertToDraftOrder(ctx, q.id, 'e2e')).ok).toBe(false);
    });

    it('the converted draft keeps the quoted total through checkout, even after a catalogue price change', async () => {
        // Vendure 3.8 recalculates every order (draft orders included) on the transition to
        // ArrangingPayment, so a catalogue price change after conversion used to move the total.
        await catalogue();
        const q = await acceptedQuote(1, 'USD');
        const ctx = await adminCtx();
        const res = await svc().convertToDraftOrder(ctx, q.id, 'e2e');
        expect(res).toMatchObject({ ok: true });
        const orderId = `T_${res.orderId}`;
        const { createShippingMethod } = await adminClient.query(gql`mutation {
            createShippingMethod(input: {
                code: "qt-free-${res.orderId}", fulfillmentHandler: "manual-fulfillment",
                checker: { code: "default-shipping-eligibility-checker", arguments: [{ name: "orderMinimum", value: "0" }] },
                calculator: { code: "default-shipping-calculator", arguments: [
                    { name: "rate", value: "0" }, { name: "includesTax", value: "auto" }, { name: "taxRate", value: "0" }] },
                translations: [{ languageCode: en, name: "Free", description: "" }] }) { id } }`);
        await adminClient.query(gql`mutation ($id: ID!) {
            setCustomerForDraftOrder(orderId: $id, input: { firstName: "Buyer", lastName: "Org", emailAddress: "buyer-draft@example.org" }) {
                ... on Order { id } ... on ErrorResult { message } } }`, { id: orderId });
        await adminClient.query(gql`mutation ($id: ID!) {
            setDraftOrderShippingAddress(orderId: $id, input: { streetLine1: "1 High St", city: "London", postalCode: "N1", countryCode: "GB" }) { id } }`, { id: orderId });
        await adminClient.query(gql`mutation ($id: ID!, $m: ID!) {
            setDraftOrderShippingMethod(orderId: $id, shippingMethodId: $m) { ... on Order { id } ... on ErrorResult { message } } }`,
            { id: orderId, m: createShippingMethod.id });
        // The catalogue price moves after the quote was converted.
        await adminClient.query(gql`mutation ($v: ID!) { updateProductVariants(input: [{ id: $v, price: 12500 }]) { id } }`, { v: variantId });
        try {
            const { transitionOrderToState } = await adminClient.query(gql`mutation ($id: ID!) {
                transitionOrderToState(id: $id, state: "ArrangingPayment") {
                    ... on Order { id state total totalWithTax } ... on OrderStateTransitionError { transitionError } } }`, { id: orderId });
            expect(transitionOrderToState.transitionError).toBeUndefined();
            expect(transitionOrderToState.state).toBe('ArrangingPayment');
            expect(transitionOrderToState.totalWithTax).toBe(q.totalPence);
            expect(transitionOrderToState.totalWithTax - transitionOrderToState.total).toBe(q.vatPence);
            // On 3.8+ the catalogue moved the total and the quote surcharge was re-balanced (logged on the quote).
            const sessionsRecalc = Number(require('@vendure/core/package.json').version.split('.')[1]) >= 8;
            const events = (await svc().getQuote(q.id)).events.map((e: any) => e.type);
            expect(events.includes('repriced')).toBe(sessionsRecalc);
        } finally {
            await adminClient.query(gql`mutation ($v: ID!) { updateProductVariants(input: [{ id: $v, price: 10000 }]) { id } }`, { v: variantId });
        }
    });

    it('a quote in a currency its channel does not sell is refused, not converted at the wrong currency', async () => {
        await catalogue();
        const q = await acceptedQuote(1, 'GBP'); // the default channel sells USD only
        const res = await svc().convertToDraftOrder(await adminCtx(), q.id, 'e2e');
        expect(res.ok).toBe(false);
        expect(res.reason).toMatch(/does not sell in GBP/);
        expect((await svc().getQuote(q.id)).status).toBe('accepted');
    });

    it('a quote converts into its own channel, whichever channel the admin has open', async () => {
        await catalogue();
        const q = await acceptedQuote(dbId(secondChannel!.id), 'GBP');
        const ctx = await adminCtx(); // default channel
        const res = await svc().convertToDraftOrder(ctx, q.id, 'e2e');
        expect(res).toMatchObject({ ok: true });
        const { channels } = await orderRow(res.orderId!);
        // Vendure also files every order under the default channel; the quote's channel must be there.
        expect(channels).toContain(dbId(secondChannel!.id));
    });

    it('SEC: the quote page and the previews tell browsers and CDNs not to keep a copy', async () => {
        const q = await svc().createQuote(1, {
            customerName: 'Cache Check', customerEmail: 'cache@example.org',
            lines: [{ description: 'x', quantity: 1, unitPricePence: 100 }],
        } as any, 'e2e');
        expect((await svc().sendQuote(q.id, 'e2e')).ok).toBe(true);
        const cacheControl = (r: Response) => r.headers.get('cache-control');
        const page = await fetch(`${BASE}/quotations/quote/${q.token}`);
        expect(page.status).toBe(200);
        expect(cacheControl(page)).toBe('private, no-store');
        const unknown = await fetch(`${BASE}/quotations/quote/no-such-token`);
        expect(unknown.status).toBe(404);
        expect(cacheControl(unknown)).toBe('private, no-store');
        const declined = await fetch(`${BASE}/quotations/quote/${q.token}`, {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=decline',
        });
        expect(declined.ok).toBe(true); // Nest answers a @Post with 201
        expect(await declined.text()).toContain('Thanks for letting us know.');
        expect(cacheControl(declined)).toBe('private, no-store');
        await adminClient.asSuperAdmin();
        const auth = { authorization: `Bearer ${adminClient.getAuthToken()}` };
        for (const p of ['digest/preview', `quotes/${q.id}/preview`]) {
            const anon = await fetch(`${BASE}/quotations/${p}`);
            expect([401, 403]).toContain(anon.status);
            expect(cacheControl(anon)).toBe('private, no-store');
            const admin = await fetch(`${BASE}/quotations/${p}`, { headers: auth });
            expect(admin.status).toBe(200);
            expect(cacheControl(admin)).toBe('private, no-store');
        }
    });
});
