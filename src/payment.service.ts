// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable, OnApplicationBootstrap, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import {
    EventBus, Logger, Order, OrderService, OrderStateTransitionEvent, Payment, PaymentStateTransitionEvent,
    RequestContext, TransactionalConnection,
} from '@vendure/core';

import { DepositOverride, depositPctFor, splitDeposit } from './deposits';
import { formatMoney } from './pricing';
import { pct as clampPct } from './pro-settings';
import { PremiumRequired, QuotationProService } from './pro.service';
import { QuotePayLinkProvider, resolvePayLinkProvider } from './pay-links';
import { QuotationService } from './quotation.service';

const loggerCtx = 'Quotations';
const PAID_ORDER_STATES = new Set(['PaymentSettled', 'PartiallyShipped', 'Shipped', 'PartiallyDelivered', 'Delivered']);

/**
 * Taking payment for an accepted quote.
 *
 * Pay link (free): the accepted quote becomes a Vendure draft order at the
 * quoted total (the usual conversion), the order moves to ArrangingPayment,
 * and a pay link for it comes from HULO Payments for Vendure (detected at
 * runtime; no dependency) or from the host's own `payLinks` provider. With
 * "Pay link on acceptance" on, this happens when the customer accepts and the
 * link is e-mailed to them; staff can also create and e-mail it by hand.
 *
 * Deposits (premium): an accepted quote is paid in two parts on the same
 * order, a deposit link and then a balance link. Deposit + balance = the
 * quoted total exactly, in minor units. Each link is claimed before it is
 * created (a double click cannot make two), and the quote is marked paid
 * only when the order's settled payments cover the whole total.
 *
 * Payment state is read from Vendure itself (payment and order state events),
 * so it works with any payment method that lands on the order.
 */
@Injectable()
export class QuotationPaymentService implements OnModuleInit, OnApplicationBootstrap {
    private provider: (QuotePayLinkProvider & { source: string }) | null | undefined;

    constructor(
        private core: QuotationService,
        private pro: QuotationProService,
        private connection: TransactionalConnection,
        private orderService: OrderService,
        private eventBus: EventBus,
        private moduleRef: ModuleRef,
    ) {}

    private get db() { return this.core.sql; }

    async onModuleInit() {
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation_deposit (
                quoteId INT PRIMARY KEY,
                pct DECIMAL(5,2) NOT NULL DEFAULT 0,
                currency VARCHAR(3) NOT NULL DEFAULT '',
                totalPence INT NOT NULL DEFAULT 0,
                depositPence INT NOT NULL DEFAULT 0,
                balancePence INT NOT NULL DEFAULT 0,
                overrideMode VARCHAR(8) NOT NULL DEFAULT '',
                overridePct DECIMAL(5,2) NOT NULL DEFAULT 0,
                depositRef VARCHAR(190) NOT NULL DEFAULT '',
                depositUrl VARCHAR(1000) NOT NULL DEFAULT '',
                depositPaidAt DATETIME NULL,
                balanceState VARCHAR(12) NOT NULL DEFAULT '',
                balanceRef VARCHAR(190) NOT NULL DEFAULT '',
                balanceUrl VARCHAR(1000) NOT NULL DEFAULT '',
                balancePaidAt DATETIME NULL,
                createdAt DATETIME NOT NULL,
                updatedAt DATETIME NOT NULL
            )`);
        this.core.pageExtrasProvider = q => this.pageExtras(q);
        this.core.onTrail(e => {
            if (e.type === 'accepted') setImmediate(() => void this.onAccepted(e.quoteId).catch(err => Logger.warn(`pay link on acceptance failed: ${err?.message}`, loggerCtx)));
        });
    }

    onApplicationBootstrap() {
        this.eventBus.ofType(PaymentStateTransitionEvent).subscribe(ev => {
            if (ev.toState === 'Settled' && ev.order?.id) void this.syncOrder(ev.ctx, Number(ev.order.id)).catch(e => Logger.warn(`quote payment sync failed: ${e?.message}`, loggerCtx));
        });
        this.eventBus.ofType(OrderStateTransitionEvent).subscribe(ev => {
            if (PAID_ORDER_STATES.has(ev.toState) && ev.order?.id) void this.syncOrder(ev.ctx, Number(ev.order.id)).catch(e => Logger.warn(`quote payment sync failed: ${e?.message}`, loggerCtx));
        });
    }

    /** The pay-link provider, found once (host option, else HULO Payments for Vendure). */
    payLinkProvider(): (QuotePayLinkProvider & { source: string }) | null {
        if (this.provider === undefined) {
            this.provider = resolvePayLinkProvider(this.moduleRef, this.core.getOptions().payLinks || null);
        }
        return this.provider;
    }

    available(): boolean { return !!this.payLinkProvider(); }

    // ── deposits ────────────────────────────────────────────────────────
    async depositRow(quoteId: number): Promise<any | null> {
        const [r] = await this.db.query(`SELECT * FROM quotation_deposit WHERE quoteId = ?`, [quoteId]).catch(() => []);
        if (!r) return null;
        for (const k of ['totalPence', 'depositPence', 'balancePence']) r[k] = Number(r[k] || 0);
        r.pct = Number(r.pct || 0); r.overridePct = Number(r.overridePct || 0);
        return r;
    }

    private async ensureDepositRow(quoteId: number) {
        await this.db.query(`INSERT IGNORE INTO quotation_deposit (quoteId, createdAt, updatedAt) VALUES (?, NOW(), NOW())`, [quoteId]);
    }

    /** The deposit this quote would take now: [pct, deposit, balance]; deposit 0 = none. Needs premium. */
    async depositPlan(q: any): Promise<{ pct: number; deposit: number; balance: number }> {
        if (!this.core.isPremium()) return { pct: 0, deposit: 0, balance: Number(q.totalPence) };
        const row = await this.depositRow(Number(q.id));
        const p = depositPctFor(q, await this.pro.settings(), row as DepositOverride | null);
        const [deposit, balance] = splitDeposit(Number(q.totalPence), p, String(q.currency));
        return { pct: deposit ? p : 0, deposit, balance };
    }

    /** Per-quote deposit: '' = the default rule, 'none', or 'pct' with a percentage. Premium. */
    async setDepositOverride(quoteId: number, mode: string, pctIn: unknown): Promise<void> {
        if (!this.core.isPremium()) throw new PremiumRequired('Deposits');
        const q = await this.core.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        if (!['requested', 'draft', 'sent', 'viewed', 'accepted'].includes(q.status) || q.payRef) throw new Error('The deposit can only change before payment is set up.');
        const m = ['', 'none', 'pct'].includes(mode) ? mode : '';
        const p = clampPct(pctIn);
        if (m === 'pct' && (p <= 0 || p >= 100)) throw new Error('Enter a deposit percentage between 0 and 100.');
        await this.ensureDepositRow(quoteId);
        await this.db.query(`UPDATE quotation_deposit SET overrideMode = ?, overridePct = ?, updatedAt = NOW() WHERE quoteId = ?`, [m, m === 'pct' ? p : 0, quoteId]);
    }

    // ── pay links ───────────────────────────────────────────────────────
    /**
     * Turn an accepted quote into something the customer can pay: the draft
     * order (converted here when it is not yet), moved to ArrangingPayment, and
     * a pay link for the whole total, or for the deposit when one applies.
     * The quote is claimed first (payRef '' → 'creating'), so a double click
     * or a retried request cannot make two links; a failure releases it.
     */
    async createPayLink(quoteId: number, actor: string, opts: { email?: boolean } = {}): Promise<{ ok: boolean; reason?: string; url?: string; part?: 'full' | 'deposit' }> {
        const provider = this.payLinkProvider();
        if (!provider) return { ok: false, reason: 'Pay links need HULO Payments for Vendure (with pay links) or a payLinks provider in QuotationsPlugin.init().' };
        let q = await this.core.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        if (q.paidAt) return { ok: false, reason: 'This quote is paid already.' };
        if (q.payUrl && q.payRef && q.payRef !== 'creating') return { ok: true, url: q.payUrl, part: (await this.depositRow(quoteId))?.depositRef ? 'deposit' : 'full' };
        if (!['accepted', 'converted'].includes(q.status)) return { ok: false, reason: 'Only accepted quotes can be paid.' };
        const claim = await this.db.query(`UPDATE quotation SET payRef = 'creating', updatedAt = NOW() WHERE id = ? AND payRef = ''`, [quoteId], { needAffected: true });
        if (Number(claim?.affectedRows || 0) !== 1) return { ok: false, reason: 'The pay link is already being created.' };
        const release = () => this.db.query(`UPDATE quotation SET payRef = '' WHERE id = ? AND payRef = 'creating'`, [quoteId]).catch(() => undefined);
        try {
            const ctx = await this.core.systemCtx(Number(q.channelId));
            if (q.status === 'accepted') {
                const conv = await this.core.convertToDraftOrder(ctx, quoteId, actor || 'system', { system: true });
                if (!conv.ok) { await release(); return { ok: false, reason: conv.reason }; }
                q = await this.core.getQuote(quoteId);
            }
            const octx = await this.orderCtx(ctx, q);
            const ready = await this.readyForPayment(octx, Number(q.convertedOrderId));
            if (!ready.ok) { await release(); return { ok: false, reason: ready.reason }; }
            const order = ready.order!;
            const plan = await this.depositPlan(q);
            const part: 'full' | 'deposit' = plan.deposit > 0 ? 'deposit' : 'full';
            if (part === 'deposit') {
                await this.ensureDepositRow(quoteId);
                const dclaim = await this.db.query(`UPDATE quotation_deposit SET depositRef = 'creating', updatedAt = NOW() WHERE quoteId = ? AND depositRef = ''`, [quoteId], { needAffected: true });
                if (Number(dclaim?.affectedRows || 0) !== 1) { await release(); return { ok: false, reason: 'The deposit pay link is already being created.' }; }
            }
            let link;
            try {
                link = await provider.create(octx, {
                    orderCode: order.code,
                    amount: part === 'deposit' ? plan.deposit : undefined,
                    currency: String(q.currency),
                    description: part === 'deposit'
                        ? `Deposit of ${formatMoney(plan.deposit, q.currency)} for quotation ${q.reference}`
                        : `Quotation ${q.reference}`,
                    customerEmail: q.customerEmail || undefined,
                    returnUrl: this.core.quoteUrl(q.token),
                    expiresInHours: 24 * 30,
                    reference: part === 'deposit' ? `${q.reference}-D` : q.reference,
                    metadata: { quoteId: Number(q.id), quotePart: part, quoteReference: q.reference },
                });
            } catch (e: any) {
                if (part === 'deposit') await this.db.query(`UPDATE quotation_deposit SET depositRef = '' WHERE quoteId = ? AND depositRef = 'creating'`, [quoteId]);
                await release();
                await this.core.logEvent(quoteId, 'payment', `Pay link could not be created: ${String(e?.message || e).slice(0, 300)}`, actor);
                return { ok: false, reason: e?.message || 'The pay link could not be created.' };
            }
            const url = String(link.url).slice(0, 1000);
            const ref = String(link.ref || order.code).slice(0, 190) || order.code;
            if (part === 'deposit') {
                await this.db.query(
                    `UPDATE quotation_deposit SET pct = ?, currency = ?, totalPence = ?, depositPence = ?, balancePence = ?, depositRef = ?, depositUrl = ?,
                        depositPaidAt = NULL, balanceState = '', balanceRef = '', balanceUrl = '', balancePaidAt = NULL, updatedAt = NOW() WHERE quoteId = ?`,
                    [plan.pct, String(q.currency).slice(0, 3), Number(q.totalPence), plan.deposit, plan.balance, ref, url, quoteId]);
            }
            await this.db.query(`UPDATE quotation SET payUrl = ?, payRef = ?, payProvider = ?, updatedAt = NOW() WHERE id = ?`,
                [url, ref, String(link.provider || provider.source).slice(0, 120), quoteId]);
            await this.core.logEvent(quoteId, 'payment', part === 'deposit'
                ? `Deposit pay link created for ${formatMoney(plan.deposit, q.currency)} (${plan.pct}% of ${formatMoney(Number(q.totalPence), q.currency)}); balance ${formatMoney(plan.balance, q.currency)} to follow`
                : `Pay link created for ${formatMoney(Number(q.totalPence), q.currency)} (order ${order.code})`, actor);
            if (opts.email) await this.emailPayLink(quoteId, actor);
            return { ok: true, url, part };
        } catch (e: any) {
            await release();
            Logger.error(`pay link for quote ${quoteId} failed: ${e?.message}`, loggerCtx);
            return { ok: false, reason: e?.message || 'The pay link could not be created.' };
        }
    }

    /** The request context on the quote's channel and currency. */
    private async orderCtx(ctx: RequestContext, q: any): Promise<RequestContext> {
        if (ctx.currencyCode === q.currency) return ctx;
        return new RequestContext({
            req: ctx.req, apiType: ctx.apiType, channel: ctx.channel, session: ctx.session, languageCode: ctx.languageCode,
            currencyCode: q.currency, isAuthorized: ctx.isAuthorized, authorizedAsOwnerOnly: ctx.authorizedAsOwnerOnly,
        });
    }

    /**
     * Move the quote's draft order to ArrangingPayment (where payments can land).
     * A draft needs a customer (set at conversion) and, by default, a shipping
     * method: a free one is picked when the channel has one (a quote's price
     * never includes shipping). Otherwise the admin is told what is missing.
     */
    private async readyForPayment(ctx: RequestContext, orderId: number): Promise<{ ok: boolean; reason?: string; order?: Order }> {
        if (!orderId) return { ok: false, reason: 'The quote has no order yet.' };
        let order = await this.orderService.findOne(ctx, orderId);
        if (!order) return { ok: false, reason: `Order ${orderId} no longer exists.` };
        if (order.state === 'ArrangingPayment' || PAID_ORDER_STATES.has(order.state) || order.state === 'PaymentAuthorized') return { ok: true, order };
        if (order.state !== 'Draft') return { ok: false, reason: `Order ${order.code} is ${order.state}; it cannot take a pay link.` };
        // Vendure 3.8 asks for a transaction around order changes made outside a resolver.
        const t: any = await this.connection.withTransaction(ctx, async tx => {
            if (!order!.shippingLines?.length) {
                const quotes = await this.orderService.getEligibleShippingMethods(tx, orderId).catch(() => []);
                const free = quotes.filter(m => Number(m.priceWithTax) === 0);
                if (free.length) await this.orderService.setShippingMethod(tx, orderId, [free[0].id]).catch(() => undefined);
            }
            return this.orderService.transitionToState(tx, orderId, 'ArrangingPayment');
        });
        if (t?.errorCode) {
            return { ok: false, reason: `Draft order ${order.code} cannot move to payment yet (${t.transitionError || t.message}). Open it in Orders, add what is missing (customer, shipping method), then create the pay link again.` };
        }
        order = await this.orderService.findOne(ctx, orderId);
        return { ok: true, order: order! };
    }

    /** What the customer pays now: the deposit, then the balance, or the whole total. */
    async paymentState(q: any): Promise<{ url: string; label: string; amount: number; paid: boolean; due: 'deposit' | 'balance' | 'full' | ''; deposit: any | null }> {
        const row = q.id ? await this.depositRow(Number(q.id)) : null;
        const cur = String(q.currency || 'GBP');
        if (row?.depositRef && row.depositRef !== 'creating') {
            const depPaid = !!row.depositPaidAt;
            const balPaid = !!row.balancePaidAt || !!q.paidAt;
            if (!depPaid) return { url: row.depositUrl, label: `Pay the deposit of ${formatMoney(row.depositPence, cur)}`, amount: row.depositPence, paid: false, due: 'deposit', deposit: row };
            if (!balPaid) {
                const url = row.balanceRef && row.balanceRef !== 'creating' ? row.balanceUrl : '';
                return { url, label: `Pay the balance of ${formatMoney(row.balancePence, cur)}`, amount: row.balancePence, paid: false, due: 'balance', deposit: row };
            }
            return { url: '', label: 'Paid in full', amount: 0, paid: true, due: '', deposit: row };
        }
        if (q.paidAt) return { url: '', label: 'Paid in full', amount: 0, paid: true, due: '', deposit: null };
        if (q.payUrl && q.payRef && q.payRef !== 'creating') return { url: q.payUrl, label: `Pay ${formatMoney(Number(q.totalPence), cur)}`, amount: Number(q.totalPence), paid: false, due: 'full', deposit: null };
        return { url: '', label: '', amount: 0, paid: false, due: '', deposit: null };
    }

    /** For the customer page, the PDF and "My quotes". */
    private async pageExtras(q: any): Promise<{ payUrl?: string; payLabel?: string; paid?: boolean; depositText?: string }> {
        const st = await this.paymentState(q);
        let depositText: string | undefined;
        const cur = String(q.currency || 'GBP');
        if (st.deposit) {
            depositText = `Deposit ${formatMoney(st.deposit.depositPence, cur)} (${Number(st.deposit.pct)}%)${st.deposit.depositPaidAt ? ' paid' : ''}; balance ${formatMoney(st.deposit.balancePence, cur)}${st.deposit.balancePaidAt || q.paidAt ? ' paid' : ' to follow'}.`;
        } else if (['sent', 'viewed'].includes(q.status) && q.id) {
            const plan = await this.depositPlan(q).catch(() => ({ deposit: 0, balance: 0, pct: 0 }));
            if (plan.deposit > 0) depositText = `On acceptance a deposit of ${formatMoney(plan.deposit, cur)} (${plan.pct}%) is due; the balance of ${formatMoney(plan.balance, cur)} follows.`;
        }
        return { payUrl: st.url || undefined, payLabel: st.label || undefined, paid: st.paid, depositText };
    }

    /** E-mail the link that is due now (deposit, balance or the whole total). */
    async emailPayLink(quoteId: number, actor: string): Promise<{ ok: boolean; reason?: string }> {
        const q = await this.core.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        const st = await this.paymentState(q);
        if (st.paid || !st.url) return { ok: false, reason: st.paid ? 'Nothing left to pay on this quote.' : 'There is no pay link to send yet.' };
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(q.customerEmail || ''))) return { ok: false, reason: 'The quote has no valid customer e-mail address.' };
        const cfg = await this.core.getConfig(q.channelId);
        const cur = String(q.currency || 'GBP');
        const amount = formatMoney(st.amount, cur);
        const subject = st.due === 'deposit' ? `Pay your deposit of ${amount} for quotation {{reference}}`
            : st.due === 'balance' ? `Pay the balance of ${amount} for quotation {{reference}}`
                : `Pay ${amount} for quotation {{reference}}`;
        const body = st.due === 'deposit'
            ? `Hi {{customerName}},\n\nThank you for accepting quotation {{reference}}. To go ahead, please pay the deposit of ${amount} (the total is {{total}}); we will send you the link for the balance later.\n\nBest regards,\n{{staffName}}`
            : st.due === 'balance'
                ? `Hi {{customerName}},\n\nThank you for your deposit for quotation {{reference}}. The balance of ${amount} is now due, and you can pay it securely online with the button below.\n\nBest regards,\n{{staffName}}`
                : `Hi {{customerName}},\n\nThank you for accepting quotation {{reference}}. You can pay ${amount} securely online with the button below.\n\nBest regards,\n{{staffName}}`;
        const r = await this.core.emailCustomer(q, cfg, subject, body, {
            button: { url: st.url, label: `Pay ${amount}` }, amountDue: amount,
            kind: st.due === 'deposit' ? 'pay-deposit' : st.due === 'balance' ? 'pay-balance' : 'pay-full',
        });
        if (r.ok) await this.core.logEvent(quoteId, 'invoice', `${st.due === 'deposit' ? 'Deposit' : st.due === 'balance' ? 'Balance' : 'Payment'} link (${amount}) e-mailed to ${q.customerEmail}`, actor);
        return r;
    }

    /** The customer accepted: with "Pay link on acceptance" on, create the link and e-mail it. */
    private async onAccepted(quoteId: number): Promise<void> {
        const q = await this.core.getQuote(quoteId);
        if (!q || q.status !== 'accepted') return;
        const cfg = await this.core.getConfig(q.channelId);
        if (!cfg.payLinkOnAccept || !this.available()) return;
        const r = await this.createPayLink(quoteId, 'system', { email: true });
        if (!r.ok) Logger.warn(`pay link on acceptance for ${q.reference}: ${r.reason}`, loggerCtx);
    }

    /**
     * The balance pay link, once the deposit is paid. Claimed first ('' →
     * 'creating'), so a double click cannot make two; a failure releases it.
     * Works whatever the licence state, so a deposit taken is always completed.
     */
    async createBalance(quoteId: number, actor: string, opts: { email?: boolean } = {}): Promise<{ ok: boolean; reason?: string; url?: string }> {
        const provider = this.payLinkProvider();
        const q = await this.core.getQuote(quoteId);
        const row = q ? await this.depositRow(quoteId) : null;
        if (!q || !row?.depositRef || row.depositRef === 'creating') return { ok: false, reason: 'This quote has no deposit.' };
        if (row.balanceRef && row.balanceRef !== 'creating') {
            if (opts.email) { const r = await this.emailPayLink(quoteId, actor); if (!r.ok) return r; }
            return { ok: true, url: row.balanceUrl };
        }
        if (!row.depositPaidAt) return { ok: false, reason: 'The deposit has not been paid yet.' };
        if (q.paidAt || row.balancePaidAt) return { ok: false, reason: 'This quote is paid in full.' };
        if (!provider) return { ok: false, reason: 'Pay links need HULO Payments for Vendure.' };
        const claim = await this.db.query(
            `UPDATE quotation_deposit SET balanceState = 'creating', balanceRef = 'creating', updatedAt = NOW() WHERE quoteId = ? AND balanceState = '' AND balanceRef = ''`,
            [quoteId], { needAffected: true });
        if (Number(claim?.affectedRows || 0) !== 1) return { ok: false, reason: 'The balance pay link is already being created.' };
        const release = () => this.db.query(`UPDATE quotation_deposit SET balanceState = '', balanceRef = '' WHERE quoteId = ? AND balanceRef = 'creating'`, [quoteId]);
        try {
            const ctx = await this.orderCtx(await this.core.systemCtx(Number(q.channelId)), q);
            const order = await this.orderService.findOne(ctx, Number(q.convertedOrderId));
            if (!order) { await release(); return { ok: false, reason: 'The quote\'s order no longer exists.' }; }
            const link = await provider.create(ctx, {
                orderCode: order.code, amount: row.balancePence, currency: String(q.currency),
                description: `Balance of ${formatMoney(row.balancePence, q.currency)} for quotation ${q.reference}`,
                customerEmail: q.customerEmail || undefined, returnUrl: this.core.quoteUrl(q.token), expiresInHours: 24 * 30,
                reference: `${q.reference}-B`, metadata: { quoteId: Number(q.id), quotePart: 'balance', quoteReference: q.reference },
            });
            const url = String(link.url).slice(0, 1000);
            await this.db.query(`UPDATE quotation_deposit SET balanceState = 'open', balanceRef = ?, balanceUrl = ?, updatedAt = NOW() WHERE quoteId = ?`,
                [String(link.ref || `${order.code}-B`).slice(0, 190), url, quoteId]);
            await this.db.query(`UPDATE quotation SET payUrl = ?, updatedAt = NOW() WHERE id = ?`, [url, quoteId]);
            await this.core.logEvent(quoteId, 'payment', `Balance pay link created for ${formatMoney(row.balancePence, q.currency)}`, actor);
            if (opts.email) await this.emailPayLink(quoteId, actor);
            return { ok: true, url };
        } catch (e: any) {
            await release();
            return { ok: false, reason: e?.message || 'The balance pay link could not be created.' };
        }
    }

    /**
     * Payments landed on an order: if it belongs to a quote, record the
     * deposit as paid once the settled payments cover it, and the quote as
     * paid once they cover the whole quoted total (or the order is paid).
     * Every write is conditional, so repeated events record nothing twice.
     */
    async syncOrder(ctx: RequestContext, orderId: number): Promise<void> {
        const [row] = await this.db.query(`SELECT id FROM quotation WHERE convertedOrderId = ? ORDER BY id DESC LIMIT 1`, [orderId]).catch(() => []);
        if (!row?.id) return;
        const q = await this.core.getQuote(Number(row.id));
        if (!q || q.paidAt) return;
        // Fresh repositories, not the event's context: its transaction has committed by the time subscribers run.
        void ctx;
        const payments = await this.connection.rawConnection.getRepository(Payment).find({ where: { order: { id: orderId } } as any });
        const settled = payments.filter(p => p.state === 'Settled').reduce((a, p) => a + Number(p.amount || 0), 0);
        const order = await this.connection.rawConnection.getRepository(Order).findOne({ where: { id: orderId } as any });
        const cur = String(q.currency || 'GBP');
        const dep = await this.depositRow(Number(q.id));
        if (dep?.depositRef && dep.depositRef !== 'creating' && !dep.depositPaidAt && settled >= dep.depositPence) {
            const won = await this.db.query(`UPDATE quotation_deposit SET depositPaidAt = NOW(), updatedAt = NOW() WHERE quoteId = ? AND depositPaidAt IS NULL`, [q.id], { needAffected: true });
            if (Number(won?.affectedRows || 0) === 1) {
                await this.core.logEvent(Number(q.id), 'payment', `Deposit paid: ${formatMoney(dep.depositPence, cur)}; balance of ${formatMoney(dep.balancePence, cur)} still to pay`, q.customerEmail);
            }
        }
        const fullyPaid = settled >= Number(q.totalPence) || (!!order && PAID_ORDER_STATES.has(order.state));
        if (!fullyPaid) return;
        const won = await this.db.query(`UPDATE quotation SET paidAt = NOW(), updatedAt = NOW() WHERE id = ? AND paidAt IS NULL`, [q.id], { needAffected: true });
        if (Number(won?.affectedRows || 0) !== 1) return;
        if (dep?.depositRef && dep.depositRef !== 'creating') {
            await this.db.query(`UPDATE quotation_deposit SET balancePaidAt = COALESCE(balancePaidAt, NOW()), depositPaidAt = COALESCE(depositPaidAt, NOW()), updatedAt = NOW() WHERE quoteId = ?`, [q.id]);
            await this.core.logEvent(Number(q.id), 'paid', `Paid in full: deposit ${formatMoney(dep.depositPence, cur)} + balance ${formatMoney(dep.balancePence, cur)} = ${formatMoney(dep.depositPence + dep.balancePence, cur)}`, q.customerEmail);
        } else {
            await this.core.logEvent(Number(q.id), 'paid', `Paid ${formatMoney(Number(q.totalPence), cur)}${order ? ` (order ${order.code})` : ''}`, q.customerEmail);
        }
    }

    /** For the admin quote screen. */
    async adminInfo(quoteId: number): Promise<any> {
        const q = await this.core.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        const st = await this.paymentState(q);
        const plan = await this.depositPlan(q).catch(() => ({ pct: 0, deposit: 0, balance: Number(q.totalPence) }));
        const row = await this.depositRow(quoteId);
        return {
            available: this.available(), source: this.payLinkProvider()?.source || null,
            payUrl: st.url || null, payLabel: st.label, due: st.due, paid: st.paid || !!q.paidAt, paidAt: q.paidAt || null,
            deposit: row && row.depositRef ? {
                pct: row.pct, depositPence: row.depositPence, balancePence: row.balancePence, depositPaid: !!row.depositPaidAt,
                balancePaid: !!row.balancePaidAt || !!q.paidAt, balanceLink: !!(row.balanceRef && row.balanceRef !== 'creating'),
            } : null,
            plan, override: row ? { mode: row.overrideMode || '', pct: row.overridePct } : { mode: '', pct: 0 },
        };
    }
}
