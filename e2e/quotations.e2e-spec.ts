// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import * as http from 'http';
import * as zlib from 'zlib';
import {
    EventBus, LanguageCode, Logger, mergeConfig, OrderService, PaymentMethodHandler, PaymentService, RequestContextService, TransactionalConnection, User,
} from '@vendure/core';
import gql from 'graphql-tag';
import { createTestEnvironment, testConfig } from '@vendure/testing';
import { initialData } from '../../../e2e-shared/initial-data';
import { e2eDatabase, infoSchemaScope } from '../../../e2e-shared/db';
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { QuotationsPlugin } from '../src/plugin';
import { QuotationService } from '../src/quotation.service';
import { QuotationController } from '../src/quotation.controller';
import { QuotationProService } from '../src/pro.service';
import { QuotationPaymentService } from '../src/payment.service';
import { QuotationEvent } from '../src/events';

/** Settles at once: stands in for a real provider in the deposit / balance tests. */
const testPayHandler = new PaymentMethodHandler({
    code: 'qt-test-pay',
    description: [{ languageCode: LanguageCode.en, value: 'Quotations e2e payment' }],
    args: {},
    createPayment: (_ctx, _order, amount, _args, metadata) => ({ amount, state: 'Settled' as const, transactionId: `tx-${Date.now()}-${Math.random()}`, metadata }),
    settlePayment: () => ({ success: true }),
});

/** The pay links handed out, as the host's own payLinks provider would. */
const payLinks: any[] = [];
const fakePayLinks = {
    async create(_ctx: any, input: any) {
        payLinks.push(input);
        return { url: `https://pay.example.test/${input.reference}`, ref: `ref-${input.reference}`, provider: 'e2e' };
    },
};

/**
 * Quotations targets MySQL/MariaDB and PostgreSQL through the SDK's SQL
 * adapter; this suite runs against real MariaDB and is skipped unless
 * credentials are provided via env:
 *   QT_E2E_DB_HOST QT_E2E_DB_PORT QT_E2E_DB_USER QT_E2E_DB_PASS
 */
const DB = e2eDatabase({ legacyPrefix: 'QT' });

const PORT = 3067;
const RELAY_SECRET = 'e2e-relay-secret';
const BASE = `http://localhost:${PORT}`;
const run = DB.describe;
const PART_OPTIONS = { customField: 'mpn', pattern: '^[A-Z0-9]{2,4}-\\d{5}$', label: 'Part no.', hideSku: true };

async function postRequest(body: Record<string, unknown>, headers: Record<string, string> = {}) {
    const res = await fetch(`${BASE}/quotations/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': headers.ip || '203.0.113.7', ...headers },
        body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

run(`@huloglobal/vendure-plugin-quotations (${DB.label})`, () => {
    const config = mergeConfig(testConfig, {
        apiOptions: { port: PORT },
        dbConnectionOptions: DB.dbConnectionOptions,
        plugins: [QuotationsPlugin.init({
            publicBaseUrl: BASE, disableCron: true,
            // Never reaches a server: the transport is replaced by a recorder below.
            smtp: { host: 'smtp.invalid', port: 587, user: 'e2e', pass: 'e2e', from: 'quotes@example.test' },
            payLinks: fakePayLinks,
            // The webhook receiver in this suite listens on 127.0.0.1.
            allowPrivateWebhooks: true,
            // The storefront relay's shared secret (the per-IP request limit test below).
            trustedClientIp: { secret: RELAY_SECRET },
            // Manufacturer part numbers from the host's ProductVariant custom field, as ELITE sets it (PARTS tests).
            partNumbers: PART_OPTIONS,
        })],
        paymentOptions: { paymentMethodHandlers: [testPayHandler] },
        // The host's own places for a customer's PO and VAT numbers (ELITE has both): conversion fills them.
        customFields: {
            Order: [{ name: 'poNumber', type: 'string', nullable: true }],
            Address: [{ name: 'vat', type: 'string', nullable: true }],
            ProductVariant: [{ name: 'mpn', type: 'string', nullable: true }],
        },
    });
    const { server, adminClient, shopClient } = createTestEnvironment(config);
    const setPremium = (on: boolean) => { premiumSpy?.mockRestore(); premiumSpy = jest.spyOn(QuotationsPlugin, 'hasPremiumAccess').mockReturnValue(on); };
    let premiumSpy: jest.SpyInstance | null = null;
    afterEach(() => { premiumSpy?.mockRestore(); premiumSpy = null; });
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
        // The shared e-mail design, with nothing the requester typed in the HTML either.
        expect(ack.html).toContain('We have received your quote request');
        expect(ack.html).toContain('border-bottom:3px solid');
        expect(ack.html).not.toContain('evil.example');
        expect(ack.html).not.toContain('Claim your prize');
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
        const db = adapterFor(server.app.get(TransactionalConnection).rawConnection);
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
        setPremium(true); // the weekly report preview is premium
        for (const p of ['digest/preview', `quotes/${q.id}/preview`, `quotes/${q.id}/page`, `quotes/${q.id}/pdf`]) {
            const anon = await fetch(`${BASE}/quotations/${p}`);
            expect([401, 403]).toContain(anon.status);
            expect(cacheControl(anon)).toBe('private, no-store');
            const admin = await fetch(`${BASE}/quotations/${p}`, { headers: auth });
            expect(admin.status).toBe(200);
            expect(cacheControl(admin)).toBe('private, no-store');
        }
    });

    // ── 0.9.0 parity wave ──────────────────────────────────────────────
    const db = () => adapterFor(server.app.get(TransactionalConnection).rawConnection);
    const pro = () => server.app.get(QuotationProService);
    const pay = () => server.app.get(QuotationPaymentService);
    const authHeaders = async () => { await adminClient.asSuperAdmin(); return { authorization: `Bearer ${adminClient.getAuthToken()}` }; };
    async function draft(over: any = {}) {
        return svc().createQuote(1, {
            customerName: 'Parity Buyer', customerEmail: 'parity@example.org', validityDays: 10,
            lines: [{ description: 'Service', quantity: 1, unitPricePence: 10_000 }], ...over,
        } as any, 'e2e');
    }

    it('TIER: sending and test-sending are free (no licence, no evaluation)', async () => {
        setPremium(false);
        const auth = await authHeaders();
        const q = await draft();
        const sent = await fetch(`${BASE}/quotations/quotes/${q.id}/send`, { method: 'POST', headers: auth });
        expect(sent.status).toBe(200);
        const test = await fetch(`${BASE}/quotations/quotes/${q.id}/test-send`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ to: 'staff@example.org' }) });
        expect(test.status).toBe(200);
        // Admin conversion stays premium; the checklist and weekly report are premium too.
        expect((await fetch(`${BASE}/quotations/quotes/${q.id}/convert`, { method: 'POST', headers: auth })).status).toBe(402);
        expect(await (await fetch(`${BASE}/quotations/setup`, { headers: auth })).json()).toEqual({ items: [], complete: true, locked: true });
        expect((await fetch(`${BASE}/quotations/digest/send-test`, { method: 'POST', headers: auth })).status).toBe(402);
    });

    it('validity is counted from the first send; mark-as-sent opens a draft without e-mailing', async () => {
        const q = await draft({ validityDays: 7 });
        await db().query('UPDATE quotation SET validUntil = DATE_SUB(NOW(), INTERVAL 1 DAY), createdAt = DATE_SUB(NOW(), INTERVAL 30 DAY) WHERE id = ?', [q.id]);
        const before = mails.length;
        expect(await svc().markSent(q.id, 'e2e')).toEqual({ ok: true });
        expect(mails.length).toBe(before);
        const after = await svc().getQuote(q.id);
        expect(after.status).toBe('sent');
        const days = (new Date(after.validUntil).getTime() - Date.now()) / 86_400_000;
        expect(days).toBeGreaterThan(6.9);
        expect(days).toBeLessThan(7.1);
        expect(after.events[0].detail).toMatch(/Marked as sent/);
        expect((await svc().markSent(q.id, 'e2e')).reason).toMatch(/already marked as sent/);
        // A resend keeps the date; a passed date must be extended first.
        await db().query('UPDATE quotation SET validUntil = DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id = ?', [q.id]);
        expect((await svc().sendQuote(q.id, 'e2e')).reason).toMatch(/Extend it first/);
    });

    it('staff preview does not count as an opening; the PDF works from the customer link', async () => {
        const auth = await authHeaders();
        const q = await draft();
        await svc().sendQuote(q.id, 'e2e');
        const page = await fetch(`${BASE}/quotations/quotes/${q.id}/page`, { headers: auth });
        const html = await page.text();
        expect(html).toContain('Staff preview');
        expect(html).not.toContain('name="v"');
        expect((await svc().getQuote(q.id)).status).toBe('sent');
        const pdf = await fetch(`${BASE}/quotations/quote/${q.token}/pdf`);
        expect(pdf.status).toBe(200);
        expect(pdf.headers.get('content-type')).toContain('application/pdf');
        expect(pdf.headers.get('cache-control')).toBe('private, no-store');
        expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 8).toString()).toBe('%PDF-1.4');
        expect((await svc().getQuote(q.id)).status).toBe('sent');
        // Drafts have no public PDF.
        const d = await draft();
        expect((await fetch(`${BASE}/quotations/quote/${d.token}/pdf`)).status).toBe(404);
    });

    it('quotes move on the EventBus (sent, viewed, accepted, expired)', async () => {
        const seen: QuotationEvent[] = [];
        const sub = server.app.get(EventBus).ofType(QuotationEvent).subscribe(e => seen.push(e));
        try {
            const q = await draft();
            await svc().sendQuote(q.id, 'e2e');
            const v = versionOf(await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text());
            await postForm(q.token, { action: 'accept', name: 'Parity Buyer', v });
            const e = await draft();
            await svc().sendQuote(e.id, 'e2e');
            await db().query('UPDATE quotation SET validUntil = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?', [e.id]);
            expect(await svc().expireOverdue()).toBeGreaterThanOrEqual(1);
            for (let i = 0; i < 40 && !seen.some(x => x.type === 'expired' && x.quote.id === e.id); i++) await sleep(50);
            const types = seen.filter(x => x.quote.id === q.id).map(x => x.type);
            expect(types).toEqual(expect.arrayContaining(['created', 'sent', 'viewed', 'accepted']));
            const acc = seen.find(x => x.quote.id === q.id && x.type === 'accepted')!;
            expect(acc.quote.status).toBe('accepted');
            expect(acc.detail).toContain('Parity Buyer');
            expect(seen.some(x => x.type === 'expired' && x.quote.id === e.id)).toBe(true);
            expect((await svc().getQuote(e.id)).events.some((x: any) => x.type === 'expired' && x.detail === 'Validity ended')).toBe(true);
        } finally { sub.unsubscribe(); }
    });

    it('per-e-mail request throttle is kept in the database (survives a restart of the in-memory limiter)', async () => {
        const email = 'flood@example.org';
        for (let i = 0; i < 10; i++) {
            (svc() as any).requestHits.clear();
            expect((await svc().createRequest(1, { name: 'F', email, message: `m${i}` } as any, `198.51.100.${i}`)).ok).toBe(true);
        }
        (svc() as any).requestHits.clear();
        const r = await svc().createRequest(1, { name: 'F', email: email.toUpperCase(), message: 'again' } as any, '198.51.100.99');
        expect(r).toEqual({ ok: false, reason: 'Too many requests — please try again later' });
    });

    it('B5 + 12-month report: money per currency, never summed across currencies', async () => {
        for (const [cur, p] of [['USD', 1000], ['EUR', 2000]] as const) {
            const q = await draft({ currency: cur, lines: [{ description: 'x', quantity: 1, unitPricePence: p }], vatRate: 0 });
            await svc().sendQuote(q.id, 'e2e');
            const v = versionOf(await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text());
            await postForm(q.token, { action: 'accept', name: 'B5', v });
        }
        const st = await svc().stats(null);
        expect(st.last30.valueWonByCurrency.EUR).toBeGreaterThanOrEqual(2000);
        expect(st.last30.valueWonByCurrency.USD).toBeGreaterThanOrEqual(1000);
        expect(st.last30.valueWonPence).toBeUndefined();
        const rep = await svc().monthlyReport(null);
        expect(rep.months).toHaveLength(12);
        const cur = rep.months[11];
        expect(cur.month).toBe(new Date().toISOString().slice(0, 7));
        expect(cur.created).toBeGreaterThan(0);
        expect(cur.wonByCurrency.EUR).toBeGreaterThanOrEqual(2000);
        expect(rep.currencies).toEqual(expect.arrayContaining(['EUR', 'USD']));
    });

    it('"My quotes" lists only the signed-in customer\'s own quotes (never by e-mail), without drafts', async () => {
        await adminClient.asSuperAdmin();
        const { createCustomer } = await adminClient.query(gql`mutation {
            createCustomer(input: { firstName: "My", lastName: "Quotes", emailAddress: "myquotes@example.org" }, password: "test-pass-123") {
                ... on Customer { id } ... on ErrorResult { message } } }`);
        const customerId = dbId(createCustomer.id);
        const mine = await draft({ customerId, customerEmail: 'myquotes@example.org' });
        await svc().sendQuote(mine.id, 'e2e');
        await draft({ customerId }); // a draft: never shown
        await draft({ customerEmail: 'myquotes@example.org' }); // same e-mail, not linked: never shown
        expect((await fetch(`${BASE}/quotations/my`)).status).toBe(401);
        await shopClient.asUserWithCredentials('myquotes@example.org', 'test-pass-123');
        const res = await fetch(`${BASE}/quotations/my`, { headers: { authorization: `Bearer ${shopClient.getAuthToken()}` } });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        const { items } = await res.json() as any;
        expect(items.map((i: any) => i.reference)).toEqual([mine.reference]);
        expect(items[0]).toMatchObject({ status: 'sent', canRespond: true, url: svc().quoteUrl(mine.token), pdfUrl: `${svc().quoteUrl(mine.token)}/pdf` });
        // A request posted while signed in is linked to the account.
        const posted = await fetch(`${BASE}/quotations/request`, {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${shopClient.getAuthToken()}` },
            body: JSON.stringify({ name: 'My Quotes', email: 'myquotes@example.org', message: 'Signed-in request' }),
        });
        const ref = ((await posted.json()) as any).reference;
        const again = await (await fetch(`${BASE}/quotations/my`, { headers: { authorization: `Bearer ${shopClient.getAuthToken()}` } })).json() as any;
        expect(again.items.find((i: any) => i.reference === ref)).toMatchObject({ statusLabel: 'Awaiting price', url: null, totalPence: null });
    });

    it('PREMIUM templates: save a quote as a template and start a new quote from it', async () => {
        setPremium(false);
        const q = await draft({ notes: 'Template notes', internalNotes: 'never copied', discountType: 'percent', discountValue: 5 });
        await expect(pro().saveTemplateFromQuote(q.id, 'Standard bundle', 'e2e')).rejects.toThrow(/licence/);
        setPremium(true);
        const t = await pro().saveTemplateFromQuote(q.id, 'Standard bundle', 'e2e');
        expect((await pro().listTemplates()).find(x => x.id === t.id)?.name).toBe('Standard bundle');
        const n = await pro().quoteFromTemplate(t.id, 1, 'e2e', { name: 'Rep', email: 'rep@example.org' });
        expect(n.id).not.toBe(q.id);
        expect(n.customerEmail).toBe('');
        expect(n.notes).toBe('Template notes');
        expect(n.internalNotes).toBe('');
        expect(n.totalPence).toBe(q.totalPence);
        expect(n.preparedByEmail).toBe('rep@example.org');
        await pro().deleteTemplate(t.id);
    });

    it('PREMIUM discount approval holds send and mark-as-sent (not test sends) until this exact version is approved', async () => {
        setPremium(true);
        await pro().saveSettings({ approvalMaxPct: 10, approvers: ['boss@example.org'] });
        try {
            const q = await draft({ discountType: 'percent', discountValue: 20, preparedByEmail: 'rep@example.org' });
            expect((await svc().sendQuote(q.id, 'rep@example.org')).reason).toMatch(/needs discount approval/);
            expect((await svc().markSent(q.id, 'rep@example.org')).reason).toMatch(/needs discount approval/);
            expect((await svc().testSend(q.id, 'rep@example.org')).ok).toBe(true);
            await pro().requestApproval(q.id, 'rep@example.org');
            expect((await svc().sendQuote(q.id, 'rep@example.org')).reason).toMatch(/waiting for discount approval/);
            await expect(pro().decideApproval(q.id, true, '', { email: 'rep@example.org', isSuperAdmin: true })).rejects.toThrow(/not an approver/);
            await pro().decideApproval(q.id, true, 'OK this once', { email: 'boss@example.org', isSuperAdmin: false });
            await expect(pro().decideApproval(q.id, true, '', { email: 'boss@example.org', isSuperAdmin: false })).rejects.toThrow(/no pending/);
            // An edit after approval makes the snapshot stale: approval needed again.
            const cur = await svc().getQuote(q.id);
            await svc().updateQuote(q.id, { ...cur, lines: [{ description: 'Service', quantity: 2, unitPricePence: 10_000 }] } as any, 'rep@example.org');
            for (let i = 0; i < 20 && (await pro().approvalRow(q.id))?.state !== 'stale'; i++) await sleep(50);
            expect((await pro().approvalRow(q.id)).state).toBe('stale');
            expect((await svc().sendQuote(q.id, 'rep@example.org')).reason).toMatch(/changed after approval/);
            await pro().requestApproval(q.id, 'rep@example.org');
            await pro().decideApproval(q.id, true, '', { email: 'boss@example.org', isSuperAdmin: false });
            expect((await svc().sendQuote(q.id, 'rep@example.org')).ok).toBe(true);
            // Without premium the gate is off, so no quote is ever stuck.
            const other = await draft({ discountType: 'percent', discountValue: 50 });
            setPremium(false);
            expect((await svc().sendQuote(other.id, 'e2e')).ok).toBe(true);
        } finally {
            setPremium(true);
            await pro().saveSettings({ approvalMaxPct: 0, approvers: [] });
        }
    });

    it('PREMIUM follow-up sequences: one step at a time, claimed once, only while open', async () => {
        setPremium(true);
        await pro().saveSettings({ followups: [{ enabled: true, days: 2, subject: 'Still keen on {{reference}}?', body: 'Hi {{customerName}}, {{quoteUrl}}' }] });
        await db().query(`UPDATE hulo_plugin_prefs SET prefValue = ? WHERE pluginId = 'vendure-plugin-quotations' AND prefKey = 'pro.settings'`,
            [JSON.stringify({ ...(await pro().settings()), followupsSince: '2020-01-01T00:00:00.000Z' })]);
        (pro() as any).cached = null;
        const q = await draft({ customerEmail: 'follow@example.org' });
        await svc().sendQuote(q.id, 'e2e');
        await db().query('UPDATE quotation SET sentAt = DATE_SUB(NOW(), INTERVAL 3 DAY) WHERE id = ?', [q.id]);
        const before = mails.filter(m => m.to === 'follow@example.org').length;
        expect(await pro().runFollowUps()).toBeGreaterThanOrEqual(1);
        expect(await pro().runFollowUps()).toBe(0);
        const got = mails.filter(m => m.to === 'follow@example.org');
        expect(got.length).toBe(before + 1);
        expect(got[got.length - 1].subject).toBe(`Still keen on ${q.reference}?`);
        // Quote and follow-up e-mails: the shared design, with a plain-text part that keeps the quote link.
        const sent = got[got.length - 2];
        expect(sent.html).toContain(`Your quotation ${q.reference}`);
        expect(sent.html).toContain('max-width:600px');
        expect(sent.text).toContain(`/quotations/quote/${q.token}`);
        expect(got[got.length - 1].text).toContain(`/quotations/quote/${q.token}`);
        expect(await pro().followUpsSent(q.id)).toEqual([1]);
        await pro().saveSettings({ followups: [] });
    });

    it('PREMIUM webhooks: signed JSON deliveries for trail events, retried with back-off, with a delivery log', async () => {
        setPremium(true);
        const received: any[] = [];
        let fail = true;
        const receiver = http.createServer((req, res) => {
            let body = ''; req.on('data', c => { body += c; });
            req.on('end', () => { received.push({ headers: req.headers, body }); res.writeHead(fail ? 503 : 200); res.end(); });
        });
        await new Promise<void>(r => receiver.listen(0, '127.0.0.1', () => r()));
        const url = `http://127.0.0.1:${(receiver.address() as any).port}/hook`;
        try {
            const saved = await pro().saveSettings({ webhooks: [{ url, format: 'json', events: ['quote_sent', 'quote_accepted'], enabled: true }] });
            expect(saved.errors).toEqual([]);
            const hookId = saved.settings.webhooks[0].id;
            const q = await draft();
            await svc().sendQuote(q.id, 'e2e');
            await pro().sweepWebhooks();
            await pro().dispatchWebhooks();
            expect(received.length).toBeGreaterThanOrEqual(1);
            const first = received.find(r => JSON.parse(r.body).quote?.id === q.id)!;
            const secret = await pro().webhookSecret();
            const crypto = require('crypto');
            expect(first.headers['x-hulo-signature']).toBe('sha256=' + crypto.createHmac('sha256', secret).update(`${first.headers['x-hulo-timestamp']}.${first.body}`).digest('hex'));
            expect(JSON.parse(first.body)).toMatchObject({ event: 'quote_sent', quote: { reference: q.reference } });
            let log = (await pro().webhookLog()).find((r: any) => r.quoteId === q.id)!;
            expect(log).toMatchObject({ state: 'pending', attempts: 1, code: 503 });
            // Sweeping again queues nothing twice.
            await pro().sweepWebhooks();
            expect((await pro().webhookLog()).filter((r: any) => r.quoteId === q.id)).toHaveLength(1);
            fail = false;
            await db().query('UPDATE quotation_webhook_log SET nextAt = NOW() WHERE id = ?', [log.id]);
            await pro().dispatchWebhooks();
            log = (await pro().webhookLog()).find((r: any) => r.id === log.id)!;
            expect(log).toMatchObject({ state: 'sent', attempts: 2, code: 200 });
            const test = await pro().testWebhook(hookId);
            expect(test).toMatchObject({ state: 'sent', event: 'quote_sent' });
            // A private address is refused when private webhooks are not allowed.
            (svc() as any).options.allowPrivateWebhooks = false;
            const refused = await pro().saveSettings({ webhooks: [{ url, events: ['quote_sent'] }] });
            expect(refused.errors[0]).toMatch(/private network|standard port/);
        } finally {
            (svc() as any).options.allowPrivateWebhooks = true;
            await pro().saveSettings({ webhooks: [] });
            receiver.close();
        }
    });

    it('PREMIUM sales reports by staff and source, and the CSV (formula-safe)', async () => {
        const auth = await authHeaders();
        setPremium(false);
        expect((await fetch(`${BASE}/quotations/reports/sales`, { headers: auth })).status).toBe(402);
        setPremium(true);
        const q = await draft({ customerName: '=cmd|calc', preparedByName: 'Rep One', preparedByEmail: 'Rep1@Example.org' });
        await svc().sendQuote(q.id, 'e2e');
        const rep = await (await fetch(`${BASE}/quotations/reports/sales`, { headers: auth })).json() as any;
        const row = rep.byStaff.find((r: any) => r.email === 'rep1@example.org');
        expect(row).toMatchObject({ name: 'Rep One', sent: 1, won: 0, winRatePct: 0 });
        expect(rep.bySource.find((r: any) => r.source === 'manual').created).toBeGreaterThan(0);
        const csv = await (await fetch(`${BASE}/quotations/reports/sales-csv`, { headers: auth })).text();
        expect(csv.split('\r\n')[0]).toContain('Reference,Status,Created (UTC)');
        expect(csv).toContain(`${q.reference},sent,`);
        expect(csv).toContain(`'=cmd|calc`);
    });

    async function payMethod() {
        await adminClient.asSuperAdmin();
        const { paymentMethods } = await adminClient.query(gql`{ paymentMethods { items { code } } }`);
        if (paymentMethods.items.some((m: any) => m.code === 'qt-test-pay')) return;
        await adminClient.query(gql`mutation { createPaymentMethod(input: { code: "qt-test-pay", enabled: true,
            handler: { code: "qt-test-pay", arguments: [] }, translations: [{ languageCode: en, name: "Test pay" }] }) { id } }`);
        await adminClient.query(gql`mutation {
            createShippingMethod(input: {
                code: "qt-free-global", fulfillmentHandler: "manual-fulfillment",
                checker: { code: "default-shipping-eligibility-checker", arguments: [{ name: "orderMinimum", value: "0" }] },
                calculator: { code: "default-shipping-calculator", arguments: [
                    { name: "rate", value: "0" }, { name: "includesTax", value: "auto" }, { name: "taxRate", value: "0" }] },
                translations: [{ languageCode: en, name: "Free delivery", description: "" }] }) { id } }`);
    }

    it('FREE pay link on acceptance: converts, moves the order to payment, e-mails the link; paid when the order is', async () => {
        setPremium(false);
        await catalogue();
        await payMethod();
        const cfg = (await svc().getAllConfigs()).find(c => c.channelId === 1)!;
        await svc().saveConfig({ ...cfg, payLinkOnAccept: true });
        try {
            const n = payLinks.length;
            const q = await acceptedQuote(1, 'USD');
            for (let i = 0; i < 60 && !(await svc().getQuote(q.id)).payUrl; i++) await sleep(100);
            const after = await svc().getQuote(q.id);
            expect(after.status).toBe('converted');
            expect(after.payUrl).toBe(`https://pay.example.test/${q.reference}`);
            expect(payLinks.length).toBe(n + 1);
            expect(payLinks[n]).toMatchObject({ amount: undefined, currency: 'USD', reference: q.reference });
            for (let i = 0; i < 40 && !mails.some(m => m.to === 'buyer@example.org' && /^Pay /.test(m.subject)); i++) await sleep(50);
            expect(mails.some(m => m.to === 'buyer@example.org' && m.html.includes(after.payUrl))).toBe(true);
            // The plain-text part carries the pay link too (before 0.10.0 it said "the button below" with no link).
            expect(mails.some(m => m.to === 'buyer@example.org' && /^Pay /.test(m.subject) && m.text.includes(after.payUrl))).toBe(true);
            const ctx = await adminCtx();
            const order: any = await server.app.get(OrderService).findOne(ctx, after.convertedOrderId);
            expect(order.state).toBe('ArrangingPayment');
            expect(order.totalWithTax).toBe(q.totalPence);
            expect(order.customer?.emailAddress).toBe('buyer@example.org');
            // The customer page offers the link; a second create returns the same link.
            expect(await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text()).toContain(after.payUrl);
            expect((await pay().createPayLink(q.id, 'e2e')).url).toBe(after.payUrl);
            expect(payLinks.length).toBe(n + 1);
            // Paid: the order is paid in full.
            const r: any = await server.app.get(TransactionalConnection).withTransaction(ctx, tx => server.app.get(OrderService).addPaymentToOrder(tx, order.id, { method: 'qt-test-pay', metadata: {} }));
            expect(r.state).toBe('PaymentSettled');
            for (let i = 0; i < 40 && !(await svc().getQuote(q.id)).paidAt; i++) await sleep(50);
            const paid = await svc().getQuote(q.id);
            expect(paid.paidAt).toBeTruthy();
            expect(paid.events.some((e: any) => e.type === 'paid')).toBe(true);
        } finally {
            await svc().saveConfig({ ...cfg, payLinkOnAccept: false });
        }
    });

    it('PREMIUM deposits: exact split, claim before create, deposit then balance, paid only when the balance settles', async () => {
        setPremium(true);
        await catalogue();
        await payMethod();
        await pro().saveSettings({ depositPct: 25 });
        try {
            const q = await acceptedQuote(1, 'USD'); // 16,800
            const n = payLinks.length;
            const [a, b] = await Promise.all([pay().createPayLink(q.id, 'e2e'), pay().createPayLink(q.id, 'e2e')]);
            expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
            expect(payLinks.length).toBe(n + 1);
            expect(payLinks[n]).toMatchObject({ amount: 4200, reference: `${q.reference}-D` });
            const row = await pay().depositRow(q.id);
            expect([row.depositPence, row.balancePence, row.depositPence + row.balancePence]).toEqual([4200, 12600, 16800]);
            // The balance cannot be requested before the deposit is paid.
            expect((await pay().createBalance(q.id, 'e2e')).reason).toMatch(/deposit has not been paid/);
            const ctx = await adminCtx();
            const conv = await svc().getQuote(q.id);
            let order: any = await server.app.get(OrderService).findOne(ctx, conv.convertedOrderId);
            await server.app.get(TransactionalConnection).withTransaction(ctx, tx => server.app.get(PaymentService).createPayment(tx, order, 4200, 'qt-test-pay', {}));
            for (let i = 0; i < 40 && !(await pay().depositRow(q.id)).depositPaidAt; i++) await sleep(50);
            expect((await pay().depositRow(q.id)).depositPaidAt).toBeTruthy();
            expect((await svc().getQuote(q.id)).paidAt).toBeNull();
            const bal = await pay().createBalance(q.id, 'e2e', { email: true });
            expect(bal.ok).toBe(true);
            expect(payLinks[payLinks.length - 1]).toMatchObject({ amount: 12600, reference: `${q.reference}-B` });
            order = await server.app.get(OrderService).findOne(ctx, conv.convertedOrderId);
            const r: any = await server.app.get(TransactionalConnection).withTransaction(ctx, tx => server.app.get(OrderService).addPaymentToOrder(tx, order.id, { method: 'qt-test-pay', metadata: {} }));
            expect(r.state).toBe('PaymentSettled');
            for (let i = 0; i < 40 && !(await svc().getQuote(q.id)).paidAt; i++) await sleep(50);
            const paid = await svc().getQuote(q.id);
            expect(paid.paidAt).toBeTruthy();
            expect(paid.events.find((e: any) => e.type === 'paid').detail).toBe('Paid in full: deposit $42.00 + balance $126.00 = $168.00');
        } finally {
            await pro().saveSettings({ depositPct: 0 });
        }
    });

    // ── 0.10.1: VAT on channels whose prices include tax ───────────────
    let incChannel: { id: string; token: string } | null = null;
    async function inclusiveChannel() {
        await catalogue();
        if (incChannel) return incChannel;
        const { zones } = await adminClient.query(gql`{ zones { items { id name } } }`);
        const gb = zones.items.find((z: any) => z.name === 'GB');
        const { createChannel } = await adminClient.query(gql`mutation ($z: ID!) {
            createChannel(input: { code: "inc-vat", token: "qt-inc", defaultLanguageCode: en, pricesIncludeTax: true,
                defaultCurrencyCode: GBP, defaultTaxZoneId: $z, defaultShippingZoneId: $z }) { ... on Channel { id token } } }`, { z: gb.id });
        incChannel = createChannel;
        const { productVariants } = await adminClient.query(gql`{ productVariants(options: { filter: { sku: { eq: "QT-OFFICE" } } }) { items { product { id } } } }`);
        // 10000 ex-VAT on the default channel; this channel lists it at 12000 including 20% VAT.
        await adminClient.query(gql`mutation ($p: ID!, $ch: ID!) { assignProductsToChannel(input: { productIds: [$p], channelId: $ch, priceFactor: 1.2 }) { id } }`,
            { p: productVariants.items[0].product.id, ch: createChannel.id });
        const db = adapterFor(server.app.get(TransactionalConnection).rawConnection);
        // priceFactor scales the price with tax, so set the list price outright.
        await db.query('UPDATE product_variant_price SET price = 12000 WHERE `channelId` = ?', [dbId(createChannel.id)]);
        return incChannel!;
    }

    it('VAT: a storefront request on a prices-include-tax channel is priced inc. VAT, with the VAT split out (never added twice)', async () => {
        const ch = await inclusiveChannel();
        (svc() as any).requestHits.clear();
        const { status, json } = await postRequest({ name: 'Inc', email: 'inc-vat@example.org', source: 'basket',
            lines: [{ productVariantId: dbId(variantId), quantity: 3 }] }, { 'vendure-token': ch.token });
        expect(status).toBe(200);
        const list = await svc().listQuotes(null, { search: 'inc-vat@example.org' });
        const q = await svc().getQuote(list.items[0].id);
        expect(q.channelId).toBe(dbId(ch.id));
        expect(q.pricesIncludeTax).toBe(true);
        expect(Number(q.vatRate)).toBe(20); // the variant's tax category in the channel's zone
        expect(q.lines[0].unitPricePence).toBe(12_000);
        expect(q.totalPence).toBe(36_000); // the basket total, not 43200
        expect(q.vatPence).toBe(6_000);
        expect(q.subTotalPence - q.discountPence).toBe(30_000);
        // The customer page shows the lines inc. VAT and the VAT the total includes.
        // (Requested quotes are not public yet, so render the page directly.)
        const page = (await import('../src/templates')).renderQuotePage(q, await svc().getConfig(q.channelId), { preview: true } as any);
        expect(page).toContain('Includes VAT (20%)');
        expect(page).toContain('Unit inc. VAT');
        expect(page).not.toContain('£432.00');
    });

    it('VAT: a storefront request on a prices-exclude-tax channel adds the variant\'s VAT on top, as before', async () => {
        await catalogue();
        (svc() as any).requestHits.clear();
        const { status } = await postRequest({ name: 'Ex', email: 'ex-vat@example.org', source: 'basket',
            lines: [{ productVariantId: dbId(variantId), quantity: 3 }] }, { 'vendure-token': secondChannel!.token });
        expect(status).toBe(200);
        const list = await svc().listQuotes(null, { search: 'ex-vat@example.org' });
        const q = await svc().getQuote(list.items[0].id);
        expect(q.pricesIncludeTax).toBe(false);
        expect(q.lines[0].unitPricePence).toBe(10_000);
        expect(q.subTotalPence).toBe(30_000);
        expect(q.vatPence).toBe(6_000);
        expect(q.totalPence).toBe(36_000);
    });

    it('VAT: an admin quote follows the channel by default, can be set either way, and edits keep the setting', async () => {
        const ch = await inclusiveChannel();
        const inc = await svc().createQuote(dbId(ch.id), { customerName: 'A', vatRate: 20,
            lines: [{ productVariantId: dbId(variantId), description: 'Office', quantity: 1, unitPricePence: 12_000 }] } as any, 'e2e');
        expect(inc.pricesIncludeTax).toBe(true);
        expect(inc.totalPence).toBe(12_000);
        expect(inc.vatPence).toBe(2_000);
        const ex = await svc().createQuote(dbId(ch.id), { customerName: 'B', vatRate: 20, pricesIncludeTax: false,
            lines: [{ description: 'Service', quantity: 1, unitPricePence: 10_000 }] } as any, 'e2e');
        expect(ex.pricesIncludeTax).toBe(false);
        expect(ex.totalPence).toBe(12_000);
        const edited = await svc().updateQuote(inc.id, { customerName: 'A', vatRate: 20, discountType: 'fixed', discountValue: 1_200,
            lines: [{ productVariantId: dbId(variantId), description: 'Office', quantity: 2, unitPricePence: 12_000 }] } as any, 'e2e');
        expect(edited.pricesIncludeTax).toBe(true);
        expect(edited.totalPence).toBe(22_800);
        expect(edited.vatPence).toBe(3_800);
        const cfg = (await svc().getAllConfigs()).find(c => c.channelId === dbId(ch.id));
        expect(cfg?.channelPricesIncludeTax).toBe(true);
        expect((await svc().getAllConfigs()).find(c => c.channelId === 1)?.channelPricesIncludeTax).toBe(false);
    });

    it('VAT: an accepted inc-VAT quote converts to a draft order at the basket total, without a VAT surcharge', async () => {
        const ch = await inclusiveChannel();
        const q0 = await svc().createQuote(dbId(ch.id), { customerName: 'Buyer', customerEmail: 'inc-buyer@example.org', vatRate: 20, currency: 'GBP',
            lines: [{ productVariantId: dbId(variantId), description: 'Office licence', quantity: 3, unitPricePence: 12_000 }] } as any, 'e2e');
        await svc().sendQuote(q0.id, 'e2e');
        const v = versionOf(await (await fetch(`${BASE}/quotations/quote/${q0.token}`)).text());
        await postForm(q0.token, { action: 'accept', name: 'Buyer', v });
        const q = await svc().getQuote(q0.id);
        expect(q.status).toBe('accepted');
        const ctx = await adminCtx();
        const res = await svc().convertToDraftOrder(ctx, q.id, 'e2e');
        expect(res).toMatchObject({ ok: true });
        const order: any = await (server.app.get(QuotationService) as any).orderService.findOne(ctx, res.orderId);
        expect(order.totalWithTax).toBe(36_000);
        expect(order.totalWithTax).toBe(q.totalPence);
        const { surcharges } = await orderRow(res.orderId!);
        expect(surcharges).toEqual([]);
        // At checkout the quoted total holds and nothing is re-balanced.
        expect(await svc().keepQuotedTotal(ctx, order)).toBe('unchanged');
    });

    it('VAT: untouched requests priced before the fix are re-priced once; sent or edited quotes are left alone', async () => {
        const ch = await inclusiveChannel();
        const mk = async (email: string) => {
            const q = await svc().createQuote(dbId(ch.id), { customerName: 'Old', customerEmail: email, vatRate: 20, pricesIncludeTax: false,
                lines: [{ productVariantId: dbId(variantId), description: 'Office licence', quantity: 3, unitPricePence: 12_000 }] } as any, `customer:${email}`);
            const db = adapterFor(server.app.get(TransactionalConnection).rawConnection);
            await db.query(`UPDATE quotation SET status='requested', requestedAt=NOW() WHERE id = ?`, [q.id]);
            return q;
        };
        const untouched = await mk('old-untouched@example.org');
        const edited = await mk('old-edited@example.org');
        await svc().logEvent(edited.id, 'updated', 'Quote updated', 'staff');
        expect(untouched.totalPence).toBe(43_200); // the double-counted figure
        const fixed = await svc().repairDoubleVatRequests();
        expect(fixed).toContain(untouched.reference);
        expect(fixed).not.toContain(edited.reference);
        const after = await svc().getQuote(untouched.id);
        expect(after).toMatchObject({ pricesIncludeTax: true, totalPence: 36_000, vatPence: 6_000, status: 'requested' });
        expect(after.events.some((e: any) => e.type === 'repriced')).toBe(true);
        expect((await svc().getQuote(edited.id)).totalPence).toBe(43_200);
        // Runs once.
        expect(await svc().repairDoubleVatRequests()).not.toContain(untouched.reference);
    });

    // ── 0.10.1: the per-IP request limit behind a storefront relay ─────
    it('IP: a relayed client address counts only with the shared secret, and each visitor gets their own budget', async () => {
        (svc() as any).requestHits.clear();
        const relay = (ip: string, secret = RELAY_SECRET) => ({ 'x-real-client-ip': ip, 'x-quotations-proxy': secret });
        // Twelve visitors through one storefront server: none throttled.
        const codes: number[] = [];
        for (let i = 0; i < 12; i++) {
            codes.push((await postRequest({ name: 'V', email: `visitor${i}@example.org`, message: 'hi' }, relay(`198.51.100.${10 + i}`))).status);
        }
        expect(codes.every(c => c === 200)).toBe(true);
        const q = await svc().getQuote((await svc().listQuotes(null, { search: 'visitor3@example.org' })).items[0].id);
        expect(q.requestIp).toBe('198.51.100.13');
        // One visitor still hits the ten-an-hour limit.
        const same: number[] = [];
        for (let i = 0; i < 11; i++) {
            same.push((await postRequest({ name: 'S', email: `same${i}@example.org`, message: 'hi' }, relay('198.51.100.200'))).status);
        }
        expect(same.slice(0, 10).every(c => c === 200)).toBe(true);
        expect(same[10]).toBe(429);
        // Without the right secret the header is ignored: the request counts against the relay's own address.
        (svc() as any).requestHits.clear();
        expect((await postRequest({ name: 'W', email: 'wrong-secret@example.org', message: 'hi' }, relay('198.51.100.77', 'nope'))).status).toBe(200);
        const w = await svc().getQuote((await svc().listQuotes(null, { search: 'wrong-secret@example.org' })).items[0].id);
        expect(w.requestIp).toMatch(/^(127\.0\.0\.1|::1)$/);
    });

    // ── 0.12.0: the customer's PO and VAT numbers ─────────────────────
    // These run last: give them the per-minute response budget and the hourly acknowledgement cap afresh.
    const freshLimits = () => {
        server.app.get(QuotationController).limiter.clear();
        (svc() as any).ackHour = { hour: 0, n: 0 };
        (svc() as any).requestHits.clear();
    };
    const orderNotes = async (orderId: number): Promise<Array<{ note: string; isPublic: boolean }>> => (await db().query(
        "SELECT `data`, `isPublic` FROM history_entry WHERE `orderId` = ? AND `type` = 'ORDER_NOTE'", [orderId]))
        .map((r: any) => ({ note: String((typeof r.data === 'string' ? JSON.parse(r.data) : r.data)?.note || ''), isPublic: !!Number(r.isPublic) }));

    it('REFS: the accept form saves an optional PO and VAT number, cleaned, and shows them back', async () => {
        freshLimits();
        const q = await svc().createQuote(1, { customerName: 'Pat', customerEmail: 'pat@example.org', lines: [{ description: 'x', quantity: 1, unitPricePence: 1_000 }] } as any, 'e2e');
        expect(q.poNumber ?? null).toBeNull();
        expect(q.customerVatNumber ?? null).toBeNull();
        expect((await svc().sendQuote(q.id, 'e2e')).ok).toBe(true);
        const page = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
        expect(page).toContain('Purchase order number (optional)');
        expect(page).toContain('VAT number (optional)');
        expect(page).not.toContain('Your PO number<strong>');
        const ok = await postForm(q.token, { action: 'accept', name: 'Pat', v: versionOf(page), poNumber: '  PO <b>77</b>\r\n/2026 ', vatNumber: 'gb 123.456-78' });
        expect(ok.html).toContain('your acceptance has been recorded');
        const after = await svc().getQuote(q.id);
        expect(after.status).toBe('accepted');
        expect(after.poNumber).toBe('PO 77 /2026');
        expect(after.customerVatNumber).toBe('GB 123456-78');
        expect(after.events.find((e: any) => e.type === 'accepted').detail).toBe('Accepted by "Pat" (PO number PO 77 /2026; VAT number GB 123456-78)');
        const shown = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
        expect(shown).toContain('Your PO number<strong>PO 77 /2026</strong>');
        expect(shown).toContain('VAT number<strong>GB 123456-78</strong>');
    });

    it('REFS: an empty field keeps what the quote has; a decline never changes them; tags never reach the page', async () => {
        freshLimits();
        const k = await svc().createQuote(1, {
            customerName: 'Kim', customerEmail: 'kim@example.org', poNumber: 'PO-OLD', customerVatNumber: 'gb 1',
            lines: [{ description: 'x', quantity: 1, unitPricePence: 1_000 }],
        } as any, 'e2e');
        expect(k.poNumber).toBe('PO-OLD');
        expect(k.customerVatNumber).toBe('GB 1');
        await svc().sendQuote(k.id, 'e2e');
        const page = await (await fetch(`${BASE}/quotations/quote/${k.token}`)).text();
        expect(page).toContain('name="poNumber" maxlength="64" autocomplete="off" value="PO-OLD"');
        await postForm(k.token, { action: 'accept', name: 'Kim', v: versionOf(page), poNumber: '', vatNumber: '   ' });
        const kept = await svc().getQuote(k.id);
        expect(kept.status).toBe('accepted');
        expect([kept.poNumber, kept.customerVatNumber]).toEqual(['PO-OLD', 'GB 1']);

        const d = await svc().createQuote(1, { customerName: 'Dee', customerEmail: 'dee@example.org', poNumber: 'KEEP-1', lines: [{ description: 'x', quantity: 1, unitPricePence: 100 }] } as any, 'e2e');
        await svc().sendQuote(d.id, 'e2e');
        await postForm(d.token, { action: 'decline', poNumber: 'NEW', vatNumber: 'GB9' });
        const declined = await svc().getQuote(d.id);
        expect(declined.status).toBe('declined');
        expect(declined.poNumber).toBe('KEEP-1');
        expect(declined.customerVatNumber ?? null).toBeNull();

        const x = await svc().createQuote(1, { customerName: 'X', customerEmail: 'x@example.org', lines: [{ description: 'x', quantity: 1, unitPricePence: 100 }] } as any, 'e2e');
        await svc().sendQuote(x.id, 'e2e');
        const xp = await (await fetch(`${BASE}/quotations/quote/${x.token}`)).text();
        await postForm(x.token, { action: 'accept', name: 'X', v: versionOf(xp), poNumber: '"><script>alert(1)</script>', vatNumber: '"><svg onload=alert(1)>' });
        const xq = await svc().getQuote(x.id);
        expect(xq.poNumber).toBe('"alert(1)');
        expect(xq.customerVatNumber ?? null).toBeNull(); // nothing left once the tag is gone
        const html = await (await fetch(`${BASE}/quotations/quote/${x.token}`)).text();
        expect(html).not.toContain('<script>alert(1)');
        expect(html).toContain('Your PO number<strong>&quot;alert(1)</strong>');
    });

    it('REFS: a storefront request carries them (searchable by PO); the acknowledgement still relays nothing typed', async () => {
        freshLimits();
        const r = await postRequest({ name: 'Req', email: 'req-refs@example.org', message: 'hi', poNumber: ' PO-REQ-1 ', vatNumber: 'ie 1234567t' });
        expect(r.status).toBe(200);
        const found = (await svc().listQuotes(null, { search: 'PO-REQ-1' })).items;
        expect(found).toHaveLength(1);
        expect(found[0].poNumber).toBe('PO-REQ-1');
        const q = await svc().getQuote(found[0].id);
        expect(q.customerVatNumber).toBe('IE 1234567T');
        for (let i = 0; i < 20 && !mails.some(m => m.to === 'req-refs@example.org'); i++) await sleep(50);
        const ack = mails.find(m => m.to === 'req-refs@example.org');
        expect(ack).toBeTruthy();
        expect(ack.text).not.toContain('PO-REQ-1');
        expect(ack.html).not.toContain('PO-REQ-1');
        expect(ack.text).not.toContain('1234567T');
    });

    it('REFS: staff can set them in any state, through the admin endpoint; an update that leaves them out keeps them', async () => {
        freshLimits();
        const q = await draft({ poNumber: 'A-1' });
        await svc().updateQuote(q.id, { customerName: 'Parity Buyer', customerEmail: 'parity@example.org', lines: [{ description: 'Service', quantity: 2, unitPricePence: 10_000 }] } as any, 'e2e');
        expect((await svc().getQuote(q.id)).poNumber).toBe('A-1');
        await svc().updateQuote(q.id, { customerName: 'Parity Buyer', customerEmail: 'parity@example.org', poNumber: '', lines: [{ description: 'Service', quantity: 2, unitPricePence: 10_000 }] } as any, 'e2e');
        expect((await svc().getQuote(q.id)).poNumber ?? null).toBeNull();
        // Accepted: the editor is closed, the references are not.
        await svc().sendQuote(q.id, 'e2e');
        const page = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
        await postForm(q.token, { action: 'accept', name: 'Parity Buyer', v: versionOf(page) });
        expect((await svc().getQuote(q.id)).status).toBe('accepted');
        await sleep(300); // the acceptance's own notifications settle first
        const sentBefore = mails.length;
        const anon = await fetch(`${BASE}/quotations/quotes/${q.id}/references`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ poNumber: 'X' }) });
        expect([401, 403]).toContain(anon.status);
        const auth = await authHeaders();
        const res = await fetch(`${BASE}/quotations/quotes/${q.id}/references`, {
            method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ poNumber: '1562/2026', customerVatNumber: 'gb 482 9301 62' }),
        });
        expect(res.ok).toBe(true);
        const body: any = await res.json();
        expect([body.poNumber, body.customerVatNumber, body.status]).toEqual(['1562/2026', 'GB 482 9301 62', 'accepted']);
        expect(body.events.find((e: any) => e.type === 'updated')).toMatchObject({ detail: 'Customer references: PO number 1562/2026; VAT number GB 482 9301 62' });
        // Only the VAT number given: the PO number stays. Nothing is e-mailed.
        const vatOnly = await svc().setReferences(q.id, { customerVatNumber: '' }, 'e2e');
        expect([vatOnly.poNumber, vatOnly.customerVatNumber ?? null]).toEqual(['1562/2026', null]);
        await sleep(200);
        expect(mails.length).toBe(sentBefore);
        // The sales CSV has both columns.
        setPremium(true);
        const csv = await pro().reportCsv(new Date(Date.now() - 86_400_000), new Date(Date.now() + 86_400_000));
        // 0.13.0 appended "Part number" after them.
        expect(csv.split('\r\n')[0].endsWith(',PO number,VAT number,Part number')).toBe(true);
        expect(csv).toContain(',1562/2026,');
    });

    it('REFS: conversion puts them in the host\'s own order fields when it has them, and always in a private order note', async () => {
        freshLimits();
        await catalogue();
        const q = await acceptedQuote(1, 'USD');
        await svc().setReferences(q.id, { poNumber: '1562/2026', customerVatNumber: 'GB 482 9301 62' }, 'e2e');
        const ctx = await adminCtx();
        const res = await svc().convertToDraftOrder(ctx, q.id, 'e2e');
        expect(res).toMatchObject({ ok: true });
        const order: any = await (svc() as any).orderService.findOne(ctx, res.orderId);
        expect(order.customFields.poNumber).toBe('1562/2026');
        expect(order.billingAddress.customFields.vat).toBe('GB 482 9301 62');
        expect(order.totalWithTax).toBe(q.totalPence);
        const notes = await orderNotes(Number(res.orderId));
        expect(notes).toEqual([{
            note: `From quotation ${q.reference}: customer PO number 1562/2026 (also in the order's PO number field); customer VAT number GB 482 9301 62 (also on the billing address).`,
            isPublic: false,
        }]);
    });

    it('REFS: without those host fields the numbers stay on the quote and go into the order note only', async () => {
        freshLimits();
        await catalogue();
        const q = await acceptedQuote(1, 'USD');
        await svc().setReferences(q.id, { poNumber: 'PO-NOTE-ONLY', customerVatNumber: 'DE 123' }, 'e2e');
        const real = (svc() as any).configService;
        (svc() as any).configService = { customFields: { Order: [], Address: [] } };
        try {
            const ctx = await adminCtx();
            const res = await svc().convertToDraftOrder(ctx, q.id, 'e2e');
            expect(res).toMatchObject({ ok: true });
            const order: any = await (svc() as any).orderService.findOne(ctx, res.orderId);
            expect(order.customFields.poNumber ?? null).toBeNull();
            expect(order.billingAddress?.customFields?.vat ?? null).toBeNull();
            expect((await orderNotes(Number(res.orderId))).map(n => n.note))
                .toEqual([`From quotation ${q.reference}: customer PO number PO-NOTE-ONLY; customer VAT number DE 123.`]);
            expect((await svc().getQuote(q.id)).poNumber).toBe('PO-NOTE-ONLY');
        } finally {
            (svc() as any).configService = real;
        }
        // A quote without references adds no note.
        const plain = await acceptedQuote(1, 'USD');
        const res2 = await svc().convertToDraftOrder(await adminCtx(), plain.id, 'e2e');
        expect(await orderNotes(Number(res2.orderId))).toEqual([]);
    });
    // ── 0.13.0 manufacturer part numbers ───────────────────────────────
    const setMpn = async (mpn: string | null) => {
        await adminClient.asSuperAdmin();
        await adminClient.query(gql`mutation ($id: ID!, $mpn: String) { updateProductVariants(input: [{ id: $id, customFields: { mpn: $mpn } }]) { id } }`, { id: variantId, mpn });
    };
    const pdfText = (pdf: Buffer) => [...pdf.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)]
        .map(m => { try { return zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { return ''; } }).join('\n');
    const catalogueLine = (over: any = {}) => ({ productVariantId: dbId(variantId), sku: 'QT-OFFICE', description: 'Office licence', quantity: 1, unitPricePence: 10_000, ...over });
    /** Run with other partNumbers options, then put the suite's back. */
    async function withPartOptions(opts: any, fn: () => Promise<void>) {
        const before = (svc() as any).options.partNumbers;
        (svc() as any).options.partNumbers = opts;
        try { await fn(); } finally { (svc() as any).options.partNumbers = before; }
    }

    it('PARTS: the column exists and the option is checked against the host config', async () => {
        // Postgres folds the unquoted DDL name to lower case.
        const cols = await db().query(`SELECT COLUMN_NAME AS c, CHARACTER_MAXIMUM_LENGTH AS n, IS_NULLABLE AS nul FROM information_schema.COLUMNS WHERE ${infoSchemaScope(DB)} AND TABLE_NAME = 'quotation_line' AND LOWER(COLUMN_NAME) = 'partnumber'`);
        expect(cols.map((r: any) => ({ c: String(r.c).toLowerCase(), n: Number(r.n), nul: r.nul }))).toEqual([{ c: 'partnumber', n: 64, nul: 'YES' }]);
        await (svc() as any).ensureSchema(); // idempotent
        expect(svc().partNumberSettings()).toEqual({ configured: true, fromCatalogue: true, customField: 'mpn', label: 'Part no.', hideSku: true, problem: null });
        const meta = await (await fetch(`${BASE}/quotations/meta`, { headers: await authHeaders() })).json();
        expect(meta.partNumbers).toMatchObject({ configured: true, fromCatalogue: true, hideSku: true, label: 'Part no.' });
    });

    it('PARTS: a catalogue line takes the variant\'s part number; page, PDF and e-mailed PDF show it and never the SKU', async () => {
        freshLimits();
        await catalogue();
        await setMpn('EP2-25205');
        const cfg = (await svc().getAllConfigs()).find(c => c.channelId === 1)!;
        await svc().saveConfig({ ...cfg, attachPdf: true });
        const q = await svc().createQuote(1, {
            customerName: 'Phil', customerEmail: 'parts@example.org',
            lines: [catalogueLine(), { description: 'Set-up (free text)', sku: 'INTERNAL-FT-9', quantity: 1, unitPricePence: 5_000 }],
        } as any, 'e2e');
        expect(q.lines.map((l: any) => [l.sku, l.partNumber ?? null])).toEqual([['QT-OFFICE', 'EP2-25205'], ['INTERNAL-FT-9', null]]);
        expect((await svc().sendQuote(q.id, 'e2e')).ok).toBe(true); // to the e2e mail recorder
        const page = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
        expect(page).toContain('Part no. EP2-25205');
        expect(page).not.toContain('QT-OFFICE');
        expect(page).not.toContain('INTERNAL-FT-9');
        const pdf = pdfText(Buffer.from(await (await fetch(`${BASE}/quotations/quote/${q.token}/pdf`)).arrayBuffer()));
        expect(pdf).toContain('Part no. EP2-25205');
        expect(pdf).not.toContain('QT-OFFICE');
        expect(pdf).not.toContain('INTERNAL-FT-9');
        for (let i = 0; i < 20 && !mails.some(m => m.to === 'parts@example.org'); i++) await sleep(50);
        const mail = mails.find(m => m.to === 'parts@example.org');
        expect(mail).toBeTruthy();
        expect(`${mail.text}${mail.html}`).not.toContain('QT-OFFICE');
        const attached = pdfText(mail.attachments?.[0]?.content || Buffer.alloc(0));
        expect(attached).toContain('Part no. EP2-25205');
        expect(attached).not.toContain('QT-OFFICE');
        // The admin PDF is the customer's document, so it follows the customer rule too.
        expect(svc().partNumberDisplay()).toEqual({ label: 'Part no.', hideSku: true });
        await svc().saveConfig({ ...cfg, attachPdf: false });
        // The search shows the part number next to the SKU.
        const found = (await svc().searchVariants(1, 'QT-OFF')).find((r: any) => r.sku === 'QT-OFFICE');
        expect(found?.partNumber).toBe('EP2-25205');
    });

    it('PARTS: a storefront request snapshots it; the acknowledgement shows it, never the SKU; staff get both', async () => {
        freshLimits();
        await catalogue();
        await setMpn('EP2-25205');
        // A requester cannot set a part number: only the catalogue's is used.
        const r = await postRequest({ name: 'Req Parts', email: 'req-parts@example.org', lines: [{ sku: 'QT-OFFICE', quantity: 2, partNumber: 'EVIL-99999' }] });
        expect(r.status).toBe(200);
        const found = (await svc().listQuotes(null, { search: r.json.reference })).items;
        const q = await svc().getQuote(found[0].id);
        expect(q.lines.map((l: any) => [l.sku, l.partNumber])).toEqual([['QT-OFFICE', 'EP2-25205']]);
        for (let i = 0; i < 20 && !mails.some(m => m.to === 'req-parts@example.org'); i++) await sleep(50);
        const ack = mails.find(m => m.to === 'req-parts@example.org');
        expect(ack.text).toContain('2 × Office licence (Part no. EP2-25205)');
        expect(`${ack.text}${ack.html}`).not.toContain('QT-OFFICE');
        expect(`${ack.text}${ack.html}`).not.toContain('EVIL-99999');
        const events = await db().query("SELECT type FROM quotation_event WHERE quoteId = ? ORDER BY id", [q.id]);
        expect(events.map((e: any) => e.type)).toContain('requested');
    });

    it('PARTS: a value that fails the pattern is not used; hideSku shows no code; without hideSku the SKU (as before)', async () => {
        freshLimits();
        await catalogue();
        await setMpn('P73-08328202524');
        const q = await svc().createQuote(1, { customerName: 'Aysha', customerEmail: 'aysha@example.org', lines: [catalogueLine()] } as any, 'e2e');
        expect(q.lines[0].partNumber ?? null).toBeNull();
        await fetch(`${BASE}/quotations/quotes/${q.id}/mark-sent`, { method: 'POST', headers: await authHeaders() });
        const hidden = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
        expect(hidden).toContain('Office licence');
        expect(hidden).not.toContain('QT-OFFICE');
        expect(hidden).not.toContain('Part no.');
        await withPartOptions({ ...PART_OPTIONS, hideSku: false }, async () => {
            const shown = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
            expect(shown).toContain('<div class="sku">QT-OFFICE</div>');
        });
        // Without the option at all, exactly as before 0.13.0.
        await withPartOptions(undefined, async () => {
            expect(await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text()).toContain('<div class="sku">QT-OFFICE</div>');
        });
    });

    it('PARTS: a part number typed by staff is kept through re-pricing and edits that leave it out; an empty one is refilled', async () => {
        freshLimits();
        await catalogue();
        await setMpn('EP2-25205');
        const auth = { ...(await authHeaders()), 'content-type': 'application/json' };
        const base = { customerName: 'Ed', customerEmail: 'ed@example.org' };
        const created = await (await fetch(`${BASE}/quotations/quotes`, { method: 'POST', headers: auth,
            body: JSON.stringify({ ...base, lines: [catalogueLine({ partNumber: '  <b>MY-OWN</b>\u0000-1 ' })] }) })).json();
        expect(created.lines[0].partNumber).toBe('MY-OWN -1');
        const put = async (lines: any[]) => (await fetch(`${BASE}/quotations/quotes/${created.id}`, { method: 'PUT', headers: auth, body: JSON.stringify({ ...base, lines }) })).json();
        // Re-priced in the editor: the typed part number stays.
        let q = await put([catalogueLine({ partNumber: 'MY-OWN -1', unitPricePence: 12_345 })]);
        expect([q.lines[0].partNumber, q.lines[0].unitPricePence]).toEqual(['MY-OWN -1', 12_345]);
        // An older page or API client that does not send the field: the stored one stays.
        q = await put([catalogueLine({ unitPricePence: 11_000 })]);
        expect(q.lines[0].partNumber).toBe('MY-OWN -1');
        // Emptied: the catalogue's again.
        q = await put([catalogueLine({ partNumber: '' })]);
        expect(q.lines[0].partNumber).toBe('EP2-25205');
        // 65 characters are cut to 64.
        q = await put([catalogueLine({ partNumber: 'X'.repeat(65) })]);
        expect(q.lines[0].partNumber).toBe('X'.repeat(64));
        // A revision carries it.
        const rev = await svc().duplicateQuote(q.id, 'e2e', true);
        expect(rev.lines[0].partNumber).toBe('X'.repeat(64));
        // The event and the fingerprint follow it; a quote without part numbers keeps its 0.12 fingerprint (unit-tested).
        const evQuote = (await svc().getQuote(q.id));
        expect(evQuote.lines[0].sku).toBe('QT-OFFICE');
    });

    it('PARTS: My quotes lists each quote\'s lines with the customer\'s code only', async () => {
        freshLimits();
        await catalogue();
        await setMpn('EP2-25205');
        const withPart = await svc().createQuote(1, { customerName: 'Mo', customerEmail: 'mo@example.org', lines: [catalogueLine()] } as any, 'e2e');
        await setMpn(null);
        const without = await svc().createQuote(1, { customerName: 'Mo', customerEmail: 'mo@example.org', lines: [catalogueLine()] } as any, 'e2e');
        const auth = await authHeaders();
        for (const q of [withPart, without]) {
            await fetch(`${BASE}/quotations/quotes/${q.id}/mark-sent`, { method: 'POST', headers: auth });
            await db().query('UPDATE quotation SET customerId = 424242 WHERE id = ?', [q.id]);
        }
        const mine = await svc().quotesForCustomer(424242, 1);
        const byRef = new Map(mine.map((m: any) => [m.reference, m]));
        expect(byRef.get(withPart.reference).lines).toEqual([{ description: 'Office licence', quantity: 1, partNumber: 'EP2-25205', code: 'Part no. EP2-25205' }]);
        expect(byRef.get(without.reference).lines).toEqual([{ description: 'Office licence', quantity: 1, partNumber: '', code: '' }]);
        expect(JSON.stringify(mine)).not.toContain('QT-OFFICE');
    });

    it('PARTS: a field the host does not have warns once; typed part numbers and hideSku still apply', async () => {
        freshLimits();
        await catalogue();
        await setMpn('EP2-25205');
        const warn = jest.spyOn(Logger, 'warn');
        try {
            await withPartOptions({ customField: 'noSuchField', hideSku: true }, async () => {
                svc().partNumberConfig(); svc().partNumberConfig();
                const q = await svc().createQuote(1, { customerName: 'W', customerEmail: 'w@example.org', lines: [catalogueLine(), catalogueLine({ partNumber: 'TYPED-1' })] } as any, 'e2e');
                expect(q.lines.map((l: any) => l.partNumber ?? null)).toEqual([null, 'TYPED-1']);
                expect(svc().partNumberSettings()).toMatchObject({ configured: true, fromCatalogue: false, hideSku: true });
                await fetch(`${BASE}/quotations/quotes/${q.id}/mark-sent`, { method: 'POST', headers: await authHeaders() });
                const page = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
                expect(page).toContain('Part no. TYPED-1');
                expect(page).not.toContain('QT-OFFICE');
            });
            const warnings = warn.mock.calls.map(c => String(c[0])).filter(m => m.startsWith('partNumbers:'));
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain('"noSuchField" is not a ProductVariant custom field');
        } finally {
            warn.mockRestore();
        }
    });

    // ── 0.14.0 last-chance price before expiry (premium) ───────────────
    const offerCfg = async (on: boolean, over: any = {}) => {
        const c = await svc().getConfig(1);
        await svc().saveConfig({ ...c, expiryOfferEnabled: on, expiryOfferPercent: 5, expiryOfferDays: 3, ...over });
    };
    /** A sent quote on channel 1 (valid for 10 days unless set) whose validity now ends in `days` days. */
    async function sentExpiring(email: string, days: number, over: any = {}) {
        const q = await draft({ customerEmail: email, vatRate: 20, ...over });
        expect((await svc().sendQuote(q.id, 'e2e')).ok).toBe(true);
        await db().query('UPDATE quotation SET validUntil = DATE_ADD(NOW(), INTERVAL ? DAY) WHERE id = ?', [days, q.id]);
        return svc().getQuote(q.id);
    }
    const mailsTo = (to: string) => mails.filter(m => String(m.to).toLowerCase() === to);
    const trail = async (id: number, type: string) => (await svc().getQuote(id)).events.filter((e: any) => e.type === type);

    it('LASTCHANCE: off by default; nothing happens with the setting off, or on without a licence', async () => {
        const fresh = await db().query('SELECT expiryOfferEnabled, expiryOfferPercent, expiryOfferDays FROM quotation_config WHERE channelId = 1');
        if (fresh.length) expect([Number(fresh[0].expiryOfferEnabled), Number(fresh[0].expiryOfferPercent), Number(fresh[0].expiryOfferDays)]).toEqual([0, 5, 3]);
        expect(await svc().getConfig(1)).toMatchObject({ expiryOfferEnabled: false, expiryOfferPercent: 5, expiryOfferDays: 3 });
        const q = await sentExpiring('offer-off@example.org', 2);
        setPremium(true);
        await pro().runExpiryOffers();
        await offerCfg(true);
        try {
            setPremium(false);
            expect(await pro().runExpiryOffers()).toBe(0);
        } finally {
            await offerCfg(false);
        }
        const after = await svc().getQuote(q.id);
        expect(after.expiryOfferAt).toBeNull();
        expect(after.expiryOfferPercent).toBeNull();
        expect(after.totalPence).toBe(q.totalPence);
        expect(after.discountType).toBe('none');
        expect(mailsTo('offer-off@example.org')).toHaveLength(1); // the quote itself
    });

    it('LASTCHANCE: the settings are kept within their bounds (0.5–50%, 1–30 days), through the admin endpoint too', async () => {
        const c = await svc().getConfig(1);
        const res = await fetch(`${BASE}/quotations/config`, {
            method: 'POST', headers: { ...(await authHeaders()), 'content-type': 'application/json' },
            body: JSON.stringify({ ...c, expiryOfferEnabled: true, expiryOfferPercent: 7.5, expiryOfferDays: 45 }),
        });
        expect(res.ok).toBe(true);
        try {
            expect(await svc().getConfig(1)).toMatchObject({ expiryOfferEnabled: true, expiryOfferPercent: 7.5, expiryOfferDays: 30 });
            await offerCfg(true, { expiryOfferPercent: 80, expiryOfferDays: 0 });
            expect(await svc().getConfig(1)).toMatchObject({ expiryOfferPercent: 50, expiryOfferDays: 1 });
            await offerCfg(true, { expiryOfferPercent: '', expiryOfferDays: '' });
            expect(await svc().getConfig(1)).toMatchObject({ expiryOfferPercent: 5, expiryOfferDays: 3 });
        } finally {
            await offerCfg(false);
        }
    });

    it('LASTCHANCE: in the window the price comes down once, one e-mail goes, the expiry reminder counts as sent; the next run does nothing', async () => {
        freshLimits();
        const q = await sentExpiring('offer-on@example.org', 2);
        const outside = await sentExpiring('offer-outside@example.org', 10, { validityDays: 30 });
        // Valid for no longer than the window: never discounted the moment it arrives.
        const short = await sentExpiring('offer-short@example.org', 2, { validityDays: 3 });
        expect(q.totalPence).toBe(12_000);
        setPremium(true);
        await offerCfg(true);
        try {
            expect(await pro().runExpiryOffers()).toBeGreaterThanOrEqual(1);
            const after = await svc().getQuote(q.id);
            expect(after.status).toBe('sent');
            expect(after.discountType).toBe('percent');
            expect(Number(after.discountValue)).toBe(5);
            expect([after.subTotalPence, after.discountPence, after.vatPence, after.totalPence]).toEqual([10_000, 500, 1_900, 11_400]);
            expect(Number(after.expiryOfferPercent)).toBe(5);
            expect(after.expiryOfferAt).toBeTruthy();
            expect(after.preOfferTotalPence).toBe(12_000);
            expect(after.preOfferDiscountType).toBe('none');
            expect(Number(after.preOfferDiscountValue)).toBe(0);
            expect(after.expiryReminderSentAt).toBeTruthy();
            // Lines never change.
            expect(after.lines.map((l: any) => [l.quantity, l.unitPricePence, l.totalPence])).toEqual(q.lines.map((l: any) => [l.quantity, l.unitPricePence, l.totalPence]));
            const got = mailsTo('offer-on@example.org');
            expect(got).toHaveLength(2);
            const until = new Date(after.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
            expect(got[1].subject).toBe(`Your quotation ${q.reference}: 5% off if you accept by ${until}`);
            expect(got[1].text).toContain(`expires on ${until}. If you accept it by then, the price is £114.00 instead of £120.00.`);
            expect(got[1].text).toContain(`/quotations/quote/${q.token}`);
            expect(got[1].html).toContain('Review and accept your quotation');
            expect(got[1].html).toContain('max-width:600px');
            const offered = await trail(q.id, 'expiry_offer');
            expect(offered).toHaveLength(1);
            expect(offered[0].detail).toBe('Last-chance price: 5% off, £120.00 → £114.00, e-mailed to offer-on@example.org');
            // The page and the PDF say so.
            const page = await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text();
            expect(page).toContain(`Last-chance price: <strong>£114.00</strong> (was £120.00) if you accept by ${until}.`);
            // Once: a second run changes nothing and sends nothing; the plain expiry reminder does not follow.
            await pro().runExpiryOffers();
            await svc().runChasers();
            const again = await svc().getQuote(q.id);
            expect(again.totalPence).toBe(11_400);
            expect(Number(again.discountValue)).toBe(5);
            expect(mailsTo('offer-on@example.org')).toHaveLength(2);
            expect(await trail(q.id, 'expiry_offer')).toHaveLength(1);
            // Outside the window, and too short a validity: untouched.
            for (const o of [outside, short]) {
                const u = await svc().getQuote(o.id);
                expect(u.expiryOfferAt).toBeNull();
                expect(u.totalPence).toBe(o.totalPence);
            }
            expect(mailsTo('offer-outside@example.org')).toHaveLength(1);
        } finally {
            await offerCfg(false);
        }
    });

    it('LASTCHANCE: a reduced price that discount approval would hold is not applied; the trail says why, once', async () => {
        const q = await sentExpiring('offer-approval@example.org', 2);
        setPremium(true);
        await pro().saveSettings({ approvalMaxPct: 3, approvers: ['boss@example.org'] });
        await offerCfg(true);
        try {
            await pro().runExpiryOffers();
            await pro().runExpiryOffers();
            const after = await svc().getQuote(q.id);
            expect(after.expiryOfferAt).toBeTruthy();
            expect(after.expiryOfferPercent).toBeNull();
            expect(after.totalPence).toBe(12_000);
            expect(after.discountType).toBe('none');
            expect(after.preOfferTotalPence).toBeNull();
            const skipped = await trail(q.id, 'expiry_offer_skip');
            expect(skipped).toHaveLength(1);
            expect(skipped[0].detail).toMatch(/^Last-chance price not offered: the reduced price would need discount approval \(the discount of 5% is over the 3% limit\)/);
            expect(mailsTo('offer-approval@example.org')).toHaveLength(1);
            // The page shows no offer.
            expect(await (await fetch(`${BASE}/quotations/quote/${q.token}`)).text()).not.toContain('Last-chance price');
        } finally {
            await offerCfg(false);
            await pro().saveSettings({ approvalMaxPct: 0, approvers: [] });
        }
    });

    it('LASTCHANCE: a page opened before the offer is told the price came down; accepting the current page converts at the reduced total exactly', async () => {
        freshLimits();
        await catalogue();
        // The default channel sells USD; a catalogue line and a free-text line, as acceptedQuote does.
        const q0 = await draft({
            customerEmail: 'offer-convert@example.org', currency: 'USD', vatRate: 20,
            lines: [
                { productVariantId: dbId(variantId), description: 'Office licence', quantity: 1, unitPricePence: 9_000 },
                { description: 'Installation (free text)', quantity: 1, unitPricePence: 5_000 },
            ],
        });
        expect((await svc().sendQuote(q0.id, 'e2e')).ok).toBe(true);
        const v1 = versionOf(await (await fetch(`${BASE}/quotations/quote/${q0.token}`)).text());
        await db().query('UPDATE quotation SET validUntil = DATE_ADD(NOW(), INTERVAL 2 DAY) WHERE id = ?', [q0.id]);
        setPremium(true);
        await offerCfg(true);
        try {
            await pro().runExpiryOffers();
        } finally {
            await offerCfg(false);
        }
        const q = await svc().getQuote(q0.id);
        expect([q.subTotalPence, q.discountPence, q.vatPence, q.totalPence]).toEqual([14_000, 700, 2_660, 15_960]);
        // Accepting from the page opened before the offer: refused, with the new price, and the current page shown.
        const stale = await postForm(q.token, { action: 'accept', name: 'Buyer', v: v1 });
        expect(stale.html).toContain('The price of this quotation has come down since you opened it: it is now $159.60 instead of $168.00');
        expect(stale.html).toContain('Last-chance price: <strong>$159.60</strong> (was $168.00)');
        expect((await svc().getQuote(q.id)).status).toBe('viewed');
        const v2 = versionOf(stale.html);
        expect(v2).toBeTruthy();
        expect(v2).not.toBe(v1);
        const ok = await postForm(q.token, { action: 'accept', name: 'Buyer', v: v2 });
        expect(ok.html).toContain('your acceptance has been recorded');
        const accepted = await svc().getQuote(q.id);
        expect(accepted.status).toBe('accepted');
        expect(accepted.totalPence).toBe(15_960);
        // No offer notice once accepted.
        expect(ok.html).not.toContain('Last-chance price');
        const ctx = await adminCtx();
        const res = await svc().convertToDraftOrder(ctx, q.id, 'e2e');
        expect(res).toMatchObject({ ok: true });
        const order: any = await (server.app.get(QuotationService) as any).orderService.findOne(ctx, res.orderId);
        expect(order.totalWithTax).toBe(15_960);
        expect(order.total).toBe(accepted.subTotalPence - accepted.discountPence);
        expect(order.totalWithTax - order.total).toBe(accepted.vatPence);
    });

    it('LASTCHANCE: a revision or a copy keeps the reduced price and never gets a second one; a staff edit drops the "was" price', async () => {
        freshLimits();
        const q = await sentExpiring('offer-revise@example.org', 2);
        setPremium(true);
        await offerCfg(true);
        try {
            await pro().runExpiryOffers();
            const offered = await svc().getQuote(q.id);
            expect(offered.totalPence).toBe(11_400);
            const copy = await svc().duplicateQuote(q.id, 'e2e', false);
            const rev = await svc().duplicateQuote(q.id, 'e2e', true);
            for (const d of [copy, rev]) {
                expect(d.status).toBe('draft');
                expect(d.discountType).toBe('percent');
                expect(Number(d.discountValue)).toBe(5);
                expect(d.totalPence).toBe(11_400);
                expect(d.expiryOfferAt).toBeTruthy();
                expect(Number(d.expiryOfferPercent)).toBe(5);
                expect(d.preOfferTotalPence).toBeNull();
            }
            expect((await svc().getQuote(q.id)).status).toBe('cancelled');
            expect((await svc().sendQuote(rev.id, 'e2e')).ok).toBe(true);
            await db().query('UPDATE quotation SET validUntil = DATE_ADD(NOW(), INTERVAL 2 DAY) WHERE id = ?', [rev.id]);
            const before = mailsTo('offer-revise@example.org').length;
            await pro().runExpiryOffers();
            const r = await svc().getQuote(rev.id);
            expect(r.totalPence).toBe(11_400);
            expect(Number(r.discountValue)).toBe(5);
            expect(await trail(rev.id, 'expiry_offer')).toHaveLength(0);
            expect(mailsTo('offer-revise@example.org')).toHaveLength(before);
            // The revision's page has no "was" price (it never had one of its own).
            expect(await (await fetch(`${BASE}/quotations/quote/${r.token}`)).text()).not.toContain('Last-chance price');

            // A staff edit of an offered quote: the reduced price stays as staff set it, the "was" price goes, no second offer.
            const e = await sentExpiring('offer-edit@example.org', 2);
            await pro().runExpiryOffers();
            const eo = await svc().getQuote(e.id);
            expect(eo.preOfferTotalPence).toBe(12_000);
            await svc().updateQuote(e.id, { ...eo, notes: 'Updated delivery note' } as any, 'e2e');
            const edited = await svc().getQuote(e.id);
            expect(edited.totalPence).toBe(11_400);
            expect(edited.preOfferTotalPence).toBeNull();
            expect(edited.expiryOfferAt).toBeTruthy();
            expect(await (await fetch(`${BASE}/quotations/quote/${e.token}`)).text()).not.toContain('Last-chance price');
            await pro().runExpiryOffers();
            expect((await svc().getQuote(e.id)).totalPence).toBe(11_400);
        } finally {
            await offerCfg(false);
        }
    });

    it('LASTCHANCE: when the e-mail fails the price goes back and the next run tries again (one trail entry for a run of failures)', async () => {
        const q = await sentExpiring('offer-fail@example.org', 2);
        const realTransporter = (svc() as any).transporter;
        (svc() as any).transporter = () => ({ sendMail: async (m: any) => {
            if (String(m.to).toLowerCase() === 'offer-fail@example.org') throw new Error('SMTP is down');
            mails.push(m);
        } });
        setPremium(true);
        await offerCfg(true);
        try {
            await pro().runExpiryOffers();
            await pro().runExpiryOffers();
            const failed = await svc().getQuote(q.id);
            expect(failed.totalPence).toBe(12_000);
            expect(failed.discountType).toBe('none');
            expect(Number(failed.discountValue)).toBe(0);
            expect([failed.subTotalPence, failed.discountPence, failed.vatPence]).toEqual([q.subTotalPence, q.discountPence, q.vatPence]);
            expect(failed.expiryOfferAt).toBeNull();
            expect(failed.expiryOfferPercent).toBeNull();
            expect(failed.preOfferTotalPence).toBeNull();
            expect(failed.expiryReminderSentAt).toBeNull();
            const fails = await trail(q.id, 'expiry_offer_fail');
            expect(fails).toHaveLength(1);
            expect(fails[0].detail).toContain('SMTP is down');
            expect(fails[0].detail).toContain('the price is back to £120.00');
            // The first failure holds the plain expiry reminder for that pass (the offer is tried again next hour),
            // so a short SMTP hiccup does not send the reminder now and the offer an hour later.
            const holds = pro().takeReminderHolds();
            expect(holds.has(Number(q.id))).toBe(true);
            expect(pro().takeReminderHolds().size).toBe(0);
            // Mail works again: the reminder still waits this pass, then the next run makes the offer.
            (svc() as any).transporter = realTransporter;
            const sentBefore = mailsTo('offer-fail@example.org').length;
            await svc().runChasers(holds);
            expect((await svc().getQuote(q.id)).expiryReminderSentAt).toBeNull();
            expect(mailsTo('offer-fail@example.org')).toHaveLength(sentBefore);
            await pro().runExpiryOffers();
            const done = await svc().getQuote(q.id);
            expect(done.totalPence).toBe(11_400);
            expect(await trail(q.id, 'expiry_offer')).toHaveLength(1);
            expect(done.expiryReminderSentAt).not.toBeNull();
            // The offer counted as the expiry reminder: the next pass sends nothing more.
            await svc().runChasers(pro().takeReminderHolds());
            expect(mailsTo('offer-fail@example.org')).toHaveLength(2);
        } finally {
            (svc() as any).transporter = realTransporter;
            await offerCfg(false);
        }
    });
});
