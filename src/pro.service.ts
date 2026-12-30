// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable, OnModuleInit } from '@nestjs/common';
import { Logger } from '@vendure/core';
import * as crypto from 'crypto';

import { approvalConfigured, approvalGateMessage, approvalHash, approvalReasons, approvalStatus, ApprovalStatus, canDecide } from './approvals';
import { csvAmount, csvLine } from './csv';
import { expiryOfferFor, ExpiryOffer, offerPercentText } from './expiry-offer';
import { formatMoney, isInclusive } from './pricing';
import { staffMail } from './emails';
import { activeSteps, defaultProSettings, ProSettings, sanitizeProSettings, TRAIL_TO_WEBHOOK, WEBHOOK_EVENTS } from './pro-settings';
import { QuotationService } from './quotation.service';
import { QuoteChannelConfig } from './types';
import {
    deliverWebhook, reportSource, signWebhook, validateWebhookUrl, webhookPayload,
    WEBHOOK_BACKOFF, WEBHOOK_KEEP_DAYS, WEBHOOK_MAX_ATTEMPTS,
} from './webhooks';

const loggerCtx = 'Quotations';
const DAY_MS = 86_400_000;
export const MAX_TEMPLATES = 500;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A premium feature was used without a licence or evaluation. */
export class PremiumRequired extends Error {
    constructor(public feature: string) { super(`${feature} needs a licence (or the 14-day evaluation).`); }
}

/**
 * The premium features: quote templates, follow-up sequences, discount
 * approval, the last-chance price before expiry, webhooks (JSON, Slack,
 * Teams) and sales reports with CSV. All of
 * them sit on top of QuotationService (its trail, its mailer, its pre-send
 * gate), the same way the WordPress Pro add-on sits on the free plugin.
 */
@Injectable()
export class QuotationProService implements OnModuleInit {
    constructor(private core: QuotationService) {}

    private get db() { return this.core.sql; }

    async onModuleInit() {
        await this.ensureSchema();
        this.core.addPreSendGate((q, mode) => this.approvalGate(q, mode));
        this.core.onTrail(e => this.onTrail(e));
    }

    async ensureSchema() {
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation_template (
                id INT AUTO_INCREMENT PRIMARY KEY,
                name VARCHAR(190) NOT NULL DEFAULT '',
                data TEXT,
                createdBy VARCHAR(190) NOT NULL DEFAULT '',
                createdAt DATETIME NOT NULL,
                updatedAt DATETIME NOT NULL
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation_followup (
                quoteId INT NOT NULL,
                step INT NOT NULL,
                state VARCHAR(12) NOT NULL DEFAULT 'sending',
                claimedAt DATETIME NOT NULL,
                sentAt DATETIME NULL,
                PRIMARY KEY (quoteId, step)
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation_approval (
                quoteId INT PRIMARY KEY,
                state VARCHAR(12) NOT NULL DEFAULT 'pending',
                hash VARCHAR(64) NOT NULL DEFAULT '',
                reasons VARCHAR(1000) NOT NULL DEFAULT '',
                requestedBy VARCHAR(190) NOT NULL DEFAULT '',
                requestedAt DATETIME NULL,
                decidedBy VARCHAR(190) NOT NULL DEFAULT '',
                decidedAt DATETIME NULL,
                comment VARCHAR(1000) NOT NULL DEFAULT '',
                updatedAt DATETIME NOT NULL
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation_webhook_log (
                id INT AUTO_INCREMENT PRIMARY KEY,
                hookId VARCHAR(16) NOT NULL,
                event VARCHAR(40) NOT NULL,
                eventKey VARCHAR(40) NOT NULL,
                quoteId INT NOT NULL DEFAULT 0,
                url VARCHAR(500) NOT NULL DEFAULT '',
                format VARCHAR(8) NOT NULL DEFAULT 'json',
                payload TEXT,
                state VARCHAR(12) NOT NULL DEFAULT 'pending',
                attempts INT NOT NULL DEFAULT 0,
                code INT NOT NULL DEFAULT 0,
                error VARCHAR(255) NOT NULL DEFAULT '',
                nextAt DATETIME NOT NULL,
                createdAt DATETIME NOT NULL,
                updatedAt DATETIME NOT NULL,
                UNIQUE (hookId, eventKey),
                INDEX idx_qwl_due (state, nextAt)
            )`);
    }

    // ── settings ────────────────────────────────────────────────────────
    private cached: { at: number; s: ProSettings } | null = null;

    async settings(): Promise<ProSettings> {
        if (this.cached && Date.now() - this.cached.at < 5_000) return this.cached.s;
        let raw: any = null;
        try { raw = JSON.parse((await this.core.prefs.get('pro.settings')) || 'null'); } catch { raw = null; }
        const s = raw ? sanitizeProSettings(raw) : defaultProSettings();
        this.cached = { at: Date.now(), s };
        return s;
    }

    /**
     * Save a patch of the settings. Webhook URLs are checked (scheme, port,
     * public address); refused ones are left out and reported in `errors`.
     */
    async saveSettings(patch: any): Promise<{ settings: ProSettings; errors: string[] }> {
        const prev = await this.settings();
        const next = sanitizeProSettings(patch || {}, prev);
        const errors: string[] = [];
        if (patch && 'webhooks' in patch) {
            const kept = [];
            for (const [i, h] of next.webhooks.entries()) {
                const v = await validateWebhookUrl(h.url, { allowPrivate: !!this.core.getOptions().allowPrivateWebhooks });
                if (!v.ok) { errors.push(`Webhook ${i + 1} was not saved: ${v.reason}`); continue; }
                kept.push({ ...h, url: v.url! });
            }
            next.webhooks = kept;
            if (kept.length) await this.webhookCursor(); // start the cursor now: history before the first webhook is not replayed
        }
        await this.core.prefs.set('pro.settings', JSON.stringify(next));
        this.cached = null;
        return { settings: next, errors };
    }

    private requirePremium(feature: string) {
        if (!this.core.isPremium()) throw new PremiumRequired(feature);
    }

    private adminUrl(): string | null {
        const base = (this.core.getOptions().publicBaseUrl || '').replace(/\/$/, '');
        return base ? `${base}/admin/extensions/quotations` : null;
    }

    // ── templates ───────────────────────────────────────────────────────
    /** The reusable part of a quote: lines, discounts, VAT, notes, terms, validity, currency. Never the customer or internal notes. */
    static templateData(q: any): any {
        return {
            lines: (q.lines || []).map((l: any) => ({
                productVariantId: l.productVariantId ? Number(l.productVariantId) : null, sku: String(l.sku || ''),
                // '' = the catalogue's part number when a quote is made from the template.
                partNumber: String(l.partNumber || ''),
                description: String(l.description || ''), quantity: Number(l.quantity) || 1,
                unitPricePence: Number(l.unitPricePence) || 0, lineDiscountPercent: Number(l.lineDiscountPercent) || 0,
            })),
            discountType: q.discountType || 'none', discountValue: Number(q.discountValue) || 0, vatRate: Number(q.vatRate),
            pricesIncludeTax: isInclusive(q),
            notes: String(q.notes || ''), terms: String(q.terms || ''), validityDays: Number(q.validityDays) || null,
            currency: String(q.currency || 'GBP'),
        };
    }

    async listTemplates(): Promise<any[]> {
        const rows = await this.db.query(`SELECT * FROM quotation_template ORDER BY name, id LIMIT ${MAX_TEMPLATES}`);
        return rows.map((r: any) => {
            let data: any = {};
            try { data = JSON.parse(r.data || '{}'); } catch { data = {}; }
            return { id: Number(r.id), name: r.name, createdBy: r.createdBy, createdAt: r.createdAt, updatedAt: r.updatedAt, lines: (data.lines || []).length, currency: data.currency, data };
        });
    }

    async saveTemplateFromQuote(quoteId: number, name: string, actor: string): Promise<any> {
        this.requirePremium('Quote templates');
        const q = await this.core.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        const [count] = await this.db.query(`SELECT COUNT(*) AS n FROM quotation_template`);
        if (Number(count?.n || 0) >= MAX_TEMPLATES) throw new Error('You have reached the maximum number of templates. Delete one first.');
        const clean = String(name || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 190) || q.reference;
        const res = await this.db.query(
            `INSERT INTO quotation_template (name, data, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, NOW(), NOW())`,
            [clean, JSON.stringify(QuotationProService.templateData(q)), actor.slice(0, 190)], { needInsertId: true });
        await this.core.logEvent(quoteId, 'comment', `Saved as template "${clean}"`, actor);
        return { id: Number(res.insertId), name: clean };
    }

    async renameTemplate(id: number, name: string): Promise<void> {
        this.requirePremium('Quote templates');
        const clean = String(name || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 190);
        if (!clean) throw new Error('A template needs a name.');
        const res = await this.db.query(`UPDATE quotation_template SET name = ?, updatedAt = NOW() WHERE id = ?`, [clean, id], { needAffected: true });
        if (!Number(res?.affectedRows || 0)) throw new Error('Template not found');
    }

    async deleteTemplate(id: number): Promise<void> {
        this.requirePremium('Quote templates');
        await this.db.query(`DELETE FROM quotation_template WHERE id = ?`, [id]);
    }

    /** A draft quote from a template; the customer is left empty for staff to fill in. */
    async quoteFromTemplate(id: number, channelId: number, actor: string, preparedBy: { name?: string; email?: string } = {}): Promise<any> {
        this.requirePremium('Quote templates');
        const [t] = await this.db.query(`SELECT * FROM quotation_template WHERE id = ?`, [id]);
        if (!t) throw new Error('Template not found');
        let d: any = {};
        try { d = JSON.parse(t.data || '{}'); } catch { d = {}; }
        const q = await this.core.createQuote(channelId, {
            customerName: '', customerEmail: '',
            lines: Array.isArray(d.lines) ? d.lines : [],
            discountType: d.discountType, discountValue: d.discountValue, vatRate: d.vatRate,
            // Templates saved before 0.10.1 were priced ex-VAT.
            pricesIncludeTax: d.pricesIncludeTax === true,
            notes: d.notes, terms: d.terms, validityDays: d.validityDays || undefined, currency: d.currency,
            preparedByName: preparedBy.name || '', preparedByEmail: preparedBy.email || '',
        } as any, actor);
        await this.core.logEvent(q.id, 'comment', `Created from template "${t.name}"`, actor);
        return this.core.getQuote(q.id);
    }

    // ── follow-up sequences ─────────────────────────────────────────────
    /**
     * Up to three extra e-mails after a quote is sent, each N days after the
     * (latest) send, only while the quote is still open and unpaid. Each step
     * is claimed (quote + step primary key) before it goes and released when
     * the e-mail fails; steps go in order, at most one e-mail a quote a day,
     * never within a day of the chaser, the expiry reminder or the last-chance
     * price. Premium.
     */
    async runFollowUps(batch = 25): Promise<number> {
        if (!this.core.isPremium()) return 0;
        const s = await this.settings();
        const steps = activeSteps(s);
        if (!steps.length || !s.followupsSince) return 0;
        const since = new Date(s.followupsSince);
        let sent = 0;
        const earlier: number[] = [];
        for (const st of steps) {
            const list = earlier.length ? earlier : [0];
            const rows = await this.db.query(
                `SELECT q.id FROM quotation q
                 WHERE q.status IN ('sent','viewed') AND q.paidAt IS NULL AND q.customerEmail <> ''
                   AND q.sentAt IS NOT NULL AND q.sentAt >= ? AND q.sentAt < DATE_SUB(NOW(), INTERVAL ? DAY)
                   AND (q.validUntil IS NULL OR q.validUntil > NOW())
                   AND (q.chaserSentAt IS NULL OR q.chaserSentAt < DATE_SUB(NOW(), INTERVAL 1 DAY))
                   AND (q.expiryReminderSentAt IS NULL OR q.expiryReminderSentAt < DATE_SUB(NOW(), INTERVAL 1 DAY))
                   AND (q.expiryOfferAt IS NULL OR q.expiryOfferPercent IS NULL OR q.expiryOfferAt < DATE_SUB(NOW(), INTERVAL 1 DAY))
                   AND NOT EXISTS (SELECT 1 FROM quotation_followup f WHERE f.quoteId = q.id AND (f.step = ? OR f.claimedAt > DATE_SUB(NOW(), INTERVAL 1 DAY)))
                   AND (SELECT COUNT(*) FROM quotation_followup e WHERE e.quoteId = q.id AND e.state = 'sent' AND e.step IN (${list.map(() => '?').join(',')})) = ?
                 ORDER BY q.sentAt, q.id LIMIT ${Math.max(1, Math.min(100, batch))}`,
                [since, st.days, st.n, ...list, earlier.length]);
            for (const r of rows) if (await this.sendStep(Number(r.id), st, steps.length)) sent++;
            earlier.push(st.n);
        }
        return sent;
    }

    private async sendStep(quoteId: number, st: { n: number; subject: string; body: string }, of: number): Promise<boolean> {
        const claim = await this.db.query(
            `INSERT IGNORE INTO quotation_followup (quoteId, step, state, claimedAt) VALUES (?, ?, 'sending', NOW())`,
            [quoteId, st.n], { needAffected: true });
        if (Number(claim?.affectedRows || 0) !== 1) return false;
        const q = await this.core.getQuote(quoteId);
        const open = q && ['sent', 'viewed'].includes(q.status) && !q.paidAt && q.customerEmail
            && (!q.validUntil || new Date(q.validUntil).getTime() > Date.now());
        const res = open ? await this.core.emailCustomer(q, await this.core.getConfig(q.channelId), st.subject, st.body, { kind: 'followup' }) : { ok: false };
        if (!res.ok) {
            await this.db.query(`DELETE FROM quotation_followup WHERE quoteId = ? AND step = ? AND state = 'sending'`, [quoteId, st.n]);
            return false;
        }
        await this.db.query(`UPDATE quotation_followup SET state = 'sent', sentAt = NOW() WHERE quoteId = ? AND step = ?`, [quoteId, st.n]);
        await this.core.logEvent(quoteId, 'followup', `Follow-up ${st.n} of ${Math.max(st.n, of)} e-mailed to ${q.customerEmail}`);
        return true;
    }

    async followUpsSent(quoteId: number): Promise<number[]> {
        const rows = await this.db.query(`SELECT step FROM quotation_followup WHERE quoteId = ? AND state = 'sent' ORDER BY step`, [quoteId]).catch(() => []);
        return rows.map((r: any) => Number(r.step));
    }

    // ── last-chance price before expiry ─────────────────────────────────
    private offerMailWarned = false;
    /**
     * Quotes whose last-chance e-mail failed for the first time in this pass:
     * the plain expiry reminder waits for them this pass, so a short SMTP
     * hiccup does not send the reminder now and the offer an hour later. A
     * second failure in a row does not hold it (the reminder may still get
     * through). Taken (and cleared) by the hourly run.
     */
    private reminderHolds = new Set<number>();

    /** The quotes the plain expiry reminder should skip this pass (see reminderHolds); clears the list. */
    takeReminderHolds(): Set<number> {
        const out = this.reminderHolds;
        this.reminderHolds = new Set<number>();
        return out;
    }

    /**
     * The last-chance price (premium; per channel, Settings → Follow-ups). On
     * each channel that has it on, open quotes (sent or viewed) that are not
     * converted, cost more than nothing, were never considered for it, are
     * valid for longer than the window (so a short quote never gets it the
     * moment it arrives) and are now within `expiryOfferDays` of their
     * validUntil: each is claimed (expiryOfferAt, a conditional update), its
     * quote-level discount grows by `expiryOfferPercent` of what the customer
     * would pay (expiry-offer.ts: same lines, same price basis, VAT split as
     * before; status and lines never change) and the customer is e-mailed
     * once. A reduced price that discount approval would hold is not applied:
     * the quote keeps its price and its trail says why. When the e-mail fails,
     * the price goes back and the claim is released, so the next hour tries
     * again. Runs after auto-expiry and before the reminders, and counts as
     * the expiry reminder, so the customer gets one e-mail about the date.
     * At most `batch` quotes a channel a pass. Returns the offers e-mailed.
     */
    async runExpiryOffers(batch = 25): Promise<number> {
        if (!this.core.isPremium()) return 0;
        const configs = (await this.core.getAllConfigs()).filter(c => c.expiryOfferEnabled);
        if (!configs.length) return 0;
        // Nothing could tell the customer: leave every price alone, and say why once.
        if (!this.core.mailConfigured()) {
            if (!this.offerMailWarned) Logger.warn('The last-chance price is on, but no SMTP server is configured: no offers are made', loggerCtx);
            this.offerMailWarned = true;
            return 0;
        }
        this.offerMailWarned = false;
        const s = await this.settings();
        let offered = 0;
        for (const cfg of configs) {
            const rows = await this.db.query(
                `SELECT id FROM quotation
                 WHERE channelId = ? AND status IN ('sent','viewed') AND expiryOfferAt IS NULL AND convertedOrderId IS NULL
                   AND totalPence > 0 AND validUntil IS NOT NULL AND validUntil > NOW() AND validUntil <= DATE_ADD(NOW(), INTERVAL ? DAY)
                   AND (validityDays IS NULL OR validityDays > ?)
                 ORDER BY validUntil, id LIMIT ${Math.max(1, Math.min(100, batch))}`,
                [cfg.channelId, cfg.expiryOfferDays, cfg.expiryOfferDays]);
            for (const r of rows) {
                try {
                    if (await this.offerOne(Number(r.id), cfg, s)) offered++;
                } catch (e: any) {
                    Logger.warn(`last-chance price for quote ${r.id} failed: ${e?.message || e}`, loggerCtx);
                }
            }
        }
        return offered;
    }

    /** One quote: claim, check, apply, e-mail, and put the price back when the e-mail fails. True when it went out. */
    private async offerOne(quoteId: number, cfg: QuoteChannelConfig, s: ProSettings): Promise<boolean> {
        const claim = await this.db.query(
            `UPDATE quotation SET expiryOfferAt = NOW()
             WHERE id = ? AND expiryOfferAt IS NULL AND status IN ('sent','viewed') AND convertedOrderId IS NULL`,
            [quoteId], { needAffected: true });
        if (Number(claim?.affectedRows || 0) !== 1) return false;
        // Back to "never considered", for the next hour to look again (the quote moved on meanwhile, or a step failed).
        const release = () => this.db.query(
            `UPDATE quotation SET expiryOfferAt = NULL WHERE id = ? AND expiryOfferPercent IS NULL`, [quoteId]).catch(() => undefined);
        // Considered and not offered, for good: expiryOfferAt stays set, the price stays as it is, the trail says why.
        const skip = async (why: string) => {
            await this.core.logEvent(quoteId, 'expiry_offer_skip', `Last-chance price not offered: ${why}`);
            return false;
        };
        let q: any;
        let offer: ExpiryOffer | null;
        try {
            q = await this.core.getQuote(quoteId);
            if (!q || !['sent', 'viewed'].includes(q.status) || !q.validUntil || new Date(q.validUntil).getTime() <= Date.now()) {
                await release();
                return false;
            }
            if (!EMAIL.test(String(q.customerEmail || ''))) return await skip('the quote has no customer e-mail address to send it to');
            offer = expiryOfferFor(q, cfg.expiryOfferPercent);
            if (!offer) return await skip('there is nothing left to take off its price');
            if (approvalConfigured(s)) {
                const reasons = approvalReasons({ ...q, ...offer.totals, discountType: offer.discountType, discountValue: offer.discountValue }, s);
                if (reasons.length) return await skip(`the reduced price would need discount approval (${reasons.join('; ')}), so the quote keeps its price`);
            }
        } catch (e) {
            await release();
            throw e;
        }
        const t = offer.totals;
        // Only over exactly the figures the offer was worked out from: an edit or a response landing meanwhile wins.
        const applied = await this.db.query(
            `UPDATE quotation SET discountType = ?, discountValue = ?, subTotalPence = ?, discountPence = ?, vatPence = ?, totalPence = ?,
                expiryOfferPercent = ?, preOfferTotalPence = ?, preOfferDiscountType = ?, preOfferDiscountValue = ?, updatedAt = NOW()
             WHERE id = ? AND status IN ('sent','viewed') AND convertedOrderId IS NULL AND expiryOfferPercent IS NULL
               AND totalPence = ? AND subTotalPence = ? AND discountPence = ? AND discountType = ? AND discountValue = ?
               AND vatRate = ? AND pricesIncludeTax = ?`,
            [offer.discountType, offer.discountValue, t.subTotalPence, t.discountPence, t.vatPence, t.totalPence,
             offer.percent, offer.wasPence, q.discountType, q.discountValue,
             quoteId, Number(q.totalPence), Number(q.subTotalPence), Number(q.discountPence), q.discountType, q.discountValue,
             q.vatRate, isInclusive(q) ? 1 : 0],
            { needAffected: true }).catch(async (e: any) => { await release(); throw e; });
        if (Number(applied?.affectedRows || 0) !== 1) {
            await release();
            return false;
        }
        const was = formatMoney(offer.wasPence, q.currency);
        const now = formatMoney(t.totalPence, q.currency);
        const fresh = await this.core.getQuote(quoteId).catch(() => null);
        const sent: { ok: boolean; reason?: string } = fresh
            ? await this.core.sendExpiryOfferEmail(fresh, cfg, { percent: offer.percent, wasPence: offer.wasPence })
                .catch((e: any) => ({ ok: false, reason: String(e?.message || e) }))
            : { ok: false, reason: 'the quote could not be read back' };
        if (sent.ok) {
            // One e-mail about the date: the plain expiry reminder does not follow.
            await this.db.query(`UPDATE quotation SET expiryReminderSentAt = COALESCE(expiryReminderSentAt, NOW()) WHERE id = ?`, [quoteId])
                .catch((e: any) => Logger.warn(`could not mark the expiry reminder of quote ${q.reference} as sent: ${e?.message}`, loggerCtx));
            await this.core.logEvent(quoteId, 'expiry_offer', `Last-chance price: ${offerPercentText(offer.percent)} off, ${was} → ${now}, e-mailed to ${fresh.customerEmail}`);
            return true;
        }
        // The e-mail failed: the earlier figures go back and the claim is released, so the next hour tries again.
        // Only while the quote still has the reduced price and is open: an acceptance at that price stands.
        const reason = String(sent.reason || 'unknown error').replace(/[\r\n]+/g, ' ').slice(0, 200);
        let restored = false;
        let restoreError = '';
        try {
            const res = await this.db.query(
                `UPDATE quotation SET discountType = ?, discountValue = ?, subTotalPence = ?, discountPence = ?, vatPence = ?, totalPence = ?,
                    expiryOfferAt = NULL, expiryOfferPercent = NULL, preOfferTotalPence = NULL, preOfferDiscountType = NULL,
                    preOfferDiscountValue = NULL, updatedAt = NOW()
                 WHERE id = ? AND status IN ('sent','viewed') AND convertedOrderId IS NULL AND expiryOfferPercent IS NOT NULL AND totalPence = ?`,
                [q.discountType, q.discountValue, Number(q.subTotalPence), Number(q.discountPence), Number(q.vatPence), Number(q.totalPence),
                 quoteId, t.totalPence], { needAffected: true });
            restored = Number(res?.affectedRows || 0) === 1;
        } catch (e: any) {
            restoreError = String(e?.message || e).replace(/[\r\n]+/g, ' ').slice(0, 200);
            Logger.error(`could not put back the price of quote ${q.reference} after its last-chance e-mail failed: ${restoreError}`, loggerCtx);
        }
        Logger.warn(`last-chance price e-mail for quote ${q.reference} failed (${reason})${restored ? '; price put back, tried again next hour' : ''}`, loggerCtx);
        if (restored) {
            // One entry for a run of failures (an SMTP outage), not one an hour.
            if (await this.lastTrailType(quoteId) !== 'expiry_offer_fail') {
                // First failure: the offer is tried again next hour, so the plain reminder waits this pass.
                this.reminderHolds.add(quoteId);
                await this.core.logEvent(quoteId, 'expiry_offer_fail', `Last-chance price e-mail failed (${reason}): the price is back to ${was}, and it is tried again every hour`);
            }
        } else {
            // Accepted at the reduced price, edited or closed meanwhile (that stands), or the database refused.
            await this.core.logEvent(quoteId, 'expiry_offer_fail', restoreError
                ? `Last-chance price e-mail failed (${reason}) and the earlier price could not be put back (${restoreError}): the quote stays at ${now}`
                : `Last-chance price e-mail failed (${reason}); the quote changed meanwhile, so it was left as it is`);
        }
        return false;
    }

    private async lastTrailType(quoteId: number): Promise<string> {
        const [row] = await this.db.query(`SELECT type FROM quotation_event WHERE quoteId = ? ORDER BY id DESC LIMIT 1`, [quoteId]).catch(() => []);
        return String(row?.type || '');
    }

    // ── discount approval ───────────────────────────────────────────────
    async approvalRow(quoteId: number): Promise<any | null> {
        const [r] = await this.db.query(`SELECT * FROM quotation_approval WHERE quoteId = ?`, [quoteId]).catch(() => []);
        return r || null;
    }

    /** Approval is enforced: premium is on and at least one limit is set. */
    async approvalActive(): Promise<boolean> {
        return this.core.isPremium() && approvalConfigured(await this.settings());
    }

    /** The pre-send gate: hold a send or mark-as-sent that needs approval (never a test send). */
    private async approvalGate(q: any, mode: string): Promise<string | null> {
        if (mode === 'test' || !(await this.approvalActive())) return null;
        const s = await this.settings();
        const st = approvalStatus(q, s, await this.approvalRow(Number(q.id)));
        return approvalGateMessage(st, approvalReasons(q, s));
    }

    /** Where the quote stands, for the quote screen. */
    async approvalInfo(quoteId: number): Promise<{ configured: boolean; active: boolean; status: ApprovalStatus; reasons: string[]; row: any | null }> {
        const s = await this.settings();
        const q = await this.core.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        const row = await this.approvalRow(quoteId);
        return {
            configured: approvalConfigured(s), active: await this.approvalActive(),
            status: approvalStatus(q, s, row), reasons: approvalReasons(q, s), row,
        };
    }

    /** Administrators who may approve: the list in the settings, else every SuperAdmin. */
    async approverEmails(): Promise<string[]> {
        const s = await this.settings();
        if (s.approvers.length) return s.approvers;
        const rows = await this.db.query(
            `SELECT DISTINCT a.\`emailAddress\` AS emailAddress FROM administrator a
             JOIN user_roles_role ur ON ur.\`userId\` = a.\`userId\`
             JOIN role r ON r.id = ur.\`roleId\`
             WHERE a.\`deletedAt\` IS NULL AND r.permissions LIKE ?`, ['%SuperAdmin%']).catch(() => []);
        return rows.map((r: any) => String(r.emailAddress || '').toLowerCase()).filter(Boolean);
    }

    async requestApproval(quoteId: number, actor: string): Promise<void> {
        this.requirePremium('Discount approval');
        const q = await this.core.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        const s = await this.settings();
        if (!approvalConfigured(s)) throw new Error('Discount approval is not set up: add a limit in Settings → Discount approval.');
        const reasons = approvalReasons(q, s);
        if (!reasons.length) throw new Error('This quote does not need approval.');
        if (!['draft', 'requested', 'sent', 'viewed', 'expired'].includes(q.status)) throw new Error('Approval is only needed before a quote is sent.');
        const st = approvalStatus(q, s, await this.approvalRow(quoteId));
        if (st === 'approved') throw new Error('This version of the quote is already approved.');
        if (st === 'pending') throw new Error('Approval has already been requested for this version.');
        const why = reasons.join('; ').slice(0, 1000);
        await this.db.query(
            `INSERT INTO quotation_approval (quoteId, state, hash, reasons, requestedBy, requestedAt, decidedBy, decidedAt, comment, updatedAt)
             VALUES (?, 'pending', ?, ?, ?, NOW(), '', NULL, '', NOW())
             ON DUPLICATE KEY UPDATE state = 'pending', hash = VALUES(hash), reasons = VALUES(reasons), requestedBy = VALUES(requestedBy),
                requestedAt = VALUES(requestedAt), decidedBy = '', decidedAt = NULL, comment = '', updatedAt = VALUES(updatedAt)`,
            [quoteId, approvalHash(q), why, actor.slice(0, 190)], { conflictColumns: ['quoteId'] });
        await this.core.logEvent(quoteId, 'approval', `Discount approval requested: ${why}`, actor);
        const preparer = String(q.preparedByEmail || actor).toLowerCase();
        const approvers = (await this.approverEmails()).filter(e => e !== preparer || (s.approvers.length === 1 && s.approvalSelfSole));
        const cur = String(q.currency || 'GBP');
        const subject = `Approval needed: quote ${q.reference} (${formatMoney(Number(q.totalPence), cur)})`;
        const cfg = await this.core.getConfig(q.channelId).catch(() => null);
        void this.core.mailStaff(approvers, subject, staffMail(cfg, {
            heading: `Approval needed: quote ${q.reference}`,
            intro: `${actor} asks for approval of this quote. It cannot be sent until it is approved.`,
            rows: [
                { label: 'Quotation', value: String(q.reference || ''), mono: true },
                { label: 'Customer', value: String(q.customerCompany || q.customerName || 'a customer') },
                { label: 'Total', value: formatMoney(Number(q.totalPence), cur) },
            ],
            list: { title: 'Why it needs approval', items: reasons },
            outro: 'Open the quote to approve or reject it.',
            button: this.core.quoteAdminUrl(q.id) ? { url: this.core.quoteAdminUrl(q.id), label: 'Review the quote' } : undefined,
        }));
    }

    /**
     * Approve or reject the version the request was made for. One conditional
     * UPDATE (pending + same hash), so a double click or two approvers at once
     * record one decision; the second gets an error.
     */
    async decideApproval(quoteId: number, approve: boolean, comment: string, approver: { email: string; isSuperAdmin: boolean; name?: string }): Promise<void> {
        this.requirePremium('Discount approval');
        const q = await this.core.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        const s = await this.settings();
        const row = await this.approvalRow(quoteId);
        const can = canDecide({ approverEmail: approver.email, isSuperAdmin: approver.isSuperAdmin, settings: s, preparerEmail: q.preparedByEmail || row?.requestedBy || '' });
        if (!can.ok) throw new Error(can.reason);
        if (!row || row.state !== 'pending') throw new Error('There is no pending approval request for this quote (it may have been decided already).');
        const hash = approvalHash(q);
        if (row.hash !== hash) throw new Error('The quote changed after approval was requested. It needs a new request.');
        const clean = String(comment || '').trim().slice(0, 1000);
        const won = await this.db.query(
            `UPDATE quotation_approval SET state = ?, decidedBy = ?, decidedAt = NOW(), comment = ?, updatedAt = NOW() WHERE quoteId = ? AND state = 'pending' AND hash = ?`,
            [approve ? 'approved' : 'rejected', approver.email.toLowerCase().slice(0, 190), clean, quoteId, hash], { needAffected: true });
        if (Number(won?.affectedRows || 0) !== 1) throw new Error('This approval request was decided already.');
        await this.core.logEvent(quoteId, 'approval', `${approve ? 'Discount approved' : 'Discount approval rejected'}${clean ? ` — ${clean}` : ''}`, approver.email);
        const to = String(q.preparedByEmail || row.requestedBy || '').toLowerCase();
        const by = approver.name || approver.email;
        const cfg = await this.core.getConfig(q.channelId).catch(() => null);
        void this.core.mailStaff([to], approve ? `Approved: quote ${q.reference} can be sent` : `Not approved: quote ${q.reference}`, staffMail(cfg, {
            heading: approve ? `Quote ${q.reference} approved` : `Quote ${q.reference} not approved`,
            intro: approve ? `${by} approved quote ${q.reference}. You can send it now.` : `${by} rejected the discount on quote ${q.reference}. Change the quote and request approval again.`,
            note: clean ? { title: 'Comment', text: clean } : undefined,
            button: this.core.quoteAdminUrl(q.id) ? { url: this.core.quoteAdminUrl(q.id), label: 'Open the quote' } : undefined,
        }));
    }

    /** Quotes waiting for a decision (newest request first) that are still on the version asked about. */
    async pendingApprovals(limit = 50): Promise<any[]> {
        const s = await this.settings();
        const rows = await this.db.query(`SELECT quoteId FROM quotation_approval WHERE state = 'pending' ORDER BY requestedAt DESC LIMIT ${Math.max(1, Math.min(200, limit))}`).catch(() => []);
        const out: any[] = [];
        for (const r of rows) {
            const q = await this.core.getQuote(Number(r.quoteId));
            if (q && approvalStatus(q, s, await this.approvalRow(q.id)) === 'pending') {
                out.push({ id: q.id, channelId: q.channelId, reference: q.reference, customerName: q.customerName, customerCompany: q.customerCompany, totalPence: q.totalPence, currency: q.currency, reasons: approvalReasons(q, s) });
            }
        }
        return out;
    }

    // ── trail → approvals invalidation + webhooks ───────────────────────
    private onTrail(e: { quoteId: number; type: string }) {
        if (e.type === 'updated') void this.invalidateApproval(e.quoteId).catch(() => undefined);
        this.nudgeWebhooks();
    }

    /** An edit after approval was given or requested makes the snapshot stale; record it once. */
    private async invalidateApproval(quoteId: number): Promise<void> {
        const row = await this.approvalRow(quoteId);
        if (!row || !['pending', 'approved'].includes(row.state)) return;
        const q = await this.core.getQuote(quoteId);
        if (!q || approvalHash(q) === row.hash) return;
        const res = await this.db.query(
            `UPDATE quotation_approval SET state = 'stale', updatedAt = NOW() WHERE quoteId = ? AND state = ? AND hash = ?`,
            [quoteId, row.state, row.hash], { needAffected: true });
        if (Number(res?.affectedRows || 0) === 1) {
            await this.core.logEvent(quoteId, 'approval', `Approval ${row.state === 'approved' ? 'given' : 'requested'} for an earlier version no longer counts: the quote changed. Request approval again.`);
        }
    }

    // ── webhooks ────────────────────────────────────────────────────────
    async webhookSecret(): Promise<string> {
        let s = await this.core.prefs.get('webhooks.secret');
        if (!s || s.length < 32) {
            const fresh = crypto.randomBytes(32).toString('hex');
            await this.core.prefs.cas('webhooks.secret', s || null, fresh);
            s = (await this.core.prefs.get('webhooks.secret')) || fresh;
        }
        return s;
    }

    async regenerateWebhookSecret(): Promise<string> {
        this.requirePremium('Webhooks');
        await this.core.prefs.set('webhooks.secret', crypto.randomBytes(32).toString('hex'));
        return this.webhookSecret();
    }

    /** The trail cursor; created at the newest entry so history is never replayed. */
    private async webhookCursor(): Promise<number> {
        const v = await this.core.prefs.get('webhooks.cursor');
        if (v !== null && v !== undefined && /^\d+$/.test(v)) return Number(v);
        const [row] = await this.db.query(`SELECT MAX(id) AS id FROM quotation_event`).catch(() => [{ id: 0 }]);
        const start = String(Number(row?.id || 0));
        await this.core.prefs.cas('webhooks.cursor', null, start);
        return Number((await this.core.prefs.get('webhooks.cursor')) || start);
    }

    private nudgeTimer: NodeJS.Timeout | null = null;
    /** Something landed on a trail: sweep and deliver shortly, in this process. */
    nudgeWebhooks() {
        if (this.nudgeTimer) return;
        this.nudgeTimer = setTimeout(() => {
            this.nudgeTimer = null;
            void (async () => {
                const s = await this.settings();
                if (!s.webhooks.some(h => h.enabled)) return;
                if ((await this.sweepWebhooks()) > 0) await this.dispatchWebhooks();
            })().catch(e => Logger.warn(`webhook delivery failed: ${e?.message}`, loggerCtx));
        }, 1_500);
        if (typeof this.nudgeTimer.unref === 'function') this.nudgeTimer.unref();
    }

    /**
     * Read the trail from the cursor and queue one delivery per event per
     * webhook that wants it (UNIQUE hook + event, so a sweep that runs twice
     * queues nothing twice). Without premium the cursor moves on and nothing
     * is queued: events from a lapse are not sent later. Returns queued count.
     */
    async sweepWebhooks(max = 500): Promise<number> {
        const s = await this.settings();
        const hooks = s.webhooks.filter(h => h.enabled && h.events.length);
        if (!hooks.length) return 0;
        const cursor = await this.webhookCursor();
        const rows = await this.db.query(
            `SELECT id, quoteId, type, detail, createdAt FROM quotation_event WHERE id > ? ORDER BY id LIMIT ${Math.max(1, Math.min(2000, max))}`, [cursor]);
        if (!rows.length) return 0;
        const last = Number(rows[rows.length - 1].id);
        // Move the cursor first, only if nobody moved it meanwhile; the UNIQUE key stops duplicates either way.
        await this.core.prefs.cas('webhooks.cursor', String(cursor), String(last));
        if (!this.core.isPremium()) return 0;
        const cfg = await this.core.getConfig(1).catch(() => null);
        let n = 0;
        for (const e of rows) {
            let event = TRAIL_TO_WEBHOOK[e.type] || '';
            if (e.type === 'approval' && String(e.detail).startsWith('Discount approval requested')) event = 'approval_requested';
            if (!event) continue;
            const q = await this.core.getQuote(Number(e.quoteId));
            if (!q) continue;
            for (const h of hooks) {
                if (!h.events.includes(event)) continue;
                n += (await this.queueDelivery(h, event, `e${e.id}`, q, String(e.detail || ''), new Date(e.createdAt), cfg?.accentColor)) ? 1 : 0;
            }
        }
        return n;
    }

    private async queueDelivery(hook: { id: string; url: string; format: any }, event: string, key: string, q: any, detail: string, at: Date, accent?: string): Promise<boolean> {
        const payload = webhookPayload(hook.format, event, q, detail, at, {
            adminUrl: this.adminUrl(), site: (this.core.getOptions().publicBaseUrl || '').replace(/\/$/, ''), accent,
        });
        const res = await this.db.query(
            `INSERT IGNORE INTO quotation_webhook_log (hookId, event, eventKey, quoteId, url, format, payload, state, attempts, code, error, nextAt, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, '', NOW(), NOW(), NOW())`,
            [hook.id, event, key.slice(0, 40), Number(q.id) || 0, hook.url, hook.format, JSON.stringify(payload)], { needAffected: true });
        return Number(res?.affectedRows || 0) === 1;
    }

    /** Send what is due; each delivery is claimed pending → sending first, so two runs never send the same one. */
    async dispatchWebhooks(batch = 20): Promise<number> {
        await this.db.query(`UPDATE quotation_webhook_log SET state = 'pending' WHERE state = 'sending' AND updatedAt < DATE_SUB(NOW(), INTERVAL 15 MINUTE)`);
        const rows = await this.db.query(
            `SELECT id FROM quotation_webhook_log WHERE state = 'pending' AND nextAt <= NOW() ORDER BY id LIMIT ${Math.max(1, Math.min(100, batch))}`);
        let n = 0;
        for (const r of rows) {
            const claim = await this.db.query(`UPDATE quotation_webhook_log SET state = 'sending', updatedAt = NOW() WHERE id = ? AND state = 'pending'`, [r.id], { needAffected: true });
            if (Number(claim?.affectedRows || 0) !== 1) continue;
            await this.deliver(Number(r.id));
            n++;
        }
        return n;
    }

    private async deliver(id: number): Promise<void> {
        const [r] = await this.db.query(`SELECT * FROM quotation_webhook_log WHERE id = ?`, [id]);
        if (!r) return;
        const attempts = Number(r.attempts || 0) + 1;
        const body = String(r.payload || '{}');
        const ts = Math.floor(Date.now() / 1000);
        let result: { ok: boolean; code: number; error: string };
        try {
            result = await deliverWebhook(String(r.url), body, {
                'Content-Type': 'application/json; charset=utf-8',
                'User-Agent': 'HULO-Quotations-Vendure',
                'X-Hulo-Event': String(r.event),
                'X-Hulo-Delivery': String(id),
                'X-Hulo-Timestamp': String(ts),
                'X-Hulo-Signature': signWebhook(await this.webhookSecret(), body, ts),
            }, { allowPrivate: !!this.core.getOptions().allowPrivateWebhooks });
        } catch (e: any) {
            result = { ok: false, code: 0, error: String(e?.message || 'failed') };
        }
        const state = result.ok ? 'sent' : attempts >= WEBHOOK_MAX_ATTEMPTS ? 'failed' : 'pending';
        const wait = WEBHOOK_BACKOFF[Math.min(attempts, WEBHOOK_BACKOFF.length - 1)] ?? 3600;
        await this.db.query(
            `UPDATE quotation_webhook_log SET state = ?, attempts = ?, code = ?, error = ?, nextAt = DATE_ADD(NOW(), INTERVAL ? SECOND), updatedAt = NOW() WHERE id = ?`,
            [state, attempts, Math.max(0, Math.min(65535, result.code)), result.error.slice(0, 255), wait, id]);
    }

    /** Hourly: sweep, deliver, and drop log rows older than 30 days. */
    async hourlyWebhooks(): Promise<void> {
        await this.sweepWebhooks();
        await this.dispatchWebhooks(100);
        await this.db.query(`DELETE FROM quotation_webhook_log WHERE createdAt < DATE_SUB(NOW(), INTERVAL ? DAY)`, [WEBHOOK_KEEP_DAYS]);
    }

    /** Queue a test delivery to one webhook and send it now. */
    async testWebhook(hookId: string): Promise<any | null> {
        this.requirePremium('Webhooks');
        const hook = (await this.settings()).webhooks.find(h => h.id === hookId);
        if (!hook) return null;
        const cur = await this.core.primaryCurrency();
        const q = {
            id: 0, channelId: 1, reference: 'TEST-0001', status: 'sent', customerName: 'Test Customer', customerCompany: 'Example Ltd',
            customerEmail: 'customer@example.com', currency: cur, totalPence: 12000, subTotalPence: 10000, discountPence: 0, vatPence: 2000,
            validUntil: new Date(Date.now() + 30 * DAY_MS), sentAt: new Date(), paidAt: null, preparedByName: '', preparedByEmail: '', requestSource: '',
            poNumber: 'PO-0001', customerVatNumber: '',
            lines: [{ productVariantId: null, sku: 'SKU-0001', partNumber: 'ABC-12345', description: 'Example item', quantity: 1, unitPricePence: 10000, lineDiscountPercent: 0, totalPence: 10000 }],
        };
        const key = `test-${crypto.randomBytes(5).toString('hex')}`;
        await this.queueDelivery(hook, 'quote_sent', key, q, 'Test delivery from HULO Quotations', new Date());
        const [row] = await this.db.query(`SELECT id FROM quotation_webhook_log WHERE hookId = ? AND eventKey = ?`, [hook.id, key]);
        if (!row) return null;
        const claim = await this.db.query(`UPDATE quotation_webhook_log SET state = 'sending', updatedAt = NOW() WHERE id = ? AND state = 'pending'`, [row.id], { needAffected: true });
        if (Number(claim?.affectedRows || 0) === 1) await this.deliver(Number(row.id));
        const [out] = await this.db.query(`SELECT id, hookId, event, quoteId, url, state, attempts, code, error, nextAt, createdAt, updatedAt FROM quotation_webhook_log WHERE id = ?`, [row.id]);
        return out || null;
    }

    async webhookLog(limit = 50): Promise<any[]> {
        return this.db.query(
            `SELECT id, hookId, event, quoteId, url, state, attempts, code, error, nextAt, createdAt, updatedAt
             FROM quotation_webhook_log ORDER BY id DESC LIMIT ${Math.max(1, Math.min(500, limit))}`);
    }

    /** Retry a failed delivery now. */
    async retryWebhook(id: number): Promise<boolean> {
        this.requirePremium('Webhooks');
        const res = await this.db.query(
            `UPDATE quotation_webhook_log SET state = 'pending', attempts = 0, nextAt = NOW(), updatedAt = NOW() WHERE id = ? AND state = 'failed'`,
            [id], { needAffected: true });
        const ok = Number(res?.affectedRows || 0) === 1;
        if (ok) void this.dispatchWebhooks().catch(() => undefined);
        return ok;
    }

    // ── sales reports ───────────────────────────────────────────────────
    /** `YYYY-MM-DD` strings (UTC) → [from, to) dates; default the last 90 days. */
    static range(from?: string, to?: string, now: Date = new Date()): { from: Date; to: Date; fromDay: string; toDay: string } {
        const ok = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
        const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        let t = ok(to) ? new Date(`${to}T00:00:00Z`) : today;
        let f = ok(from) ? new Date(`${from}T00:00:00Z`) : new Date(t.getTime() - 89 * DAY_MS);
        if (f > t) [f, t] = [t, f];
        const day = (d: Date) => d.toISOString().slice(0, 10);
        return { from: f, to: new Date(t.getTime() + DAY_MS), fromDay: day(f), toDay: day(t) };
    }

    /** Per member of staff ("prepared by", by e-mail; '' = the store): quotes sent in the range, won, win rate, value won per currency, average hours to acceptance. */
    async reportByStaff(from: Date, to: Date): Promise<any[]> {
        this.requirePremium('Sales reports');
        const rows = await this.db.query(
            `SELECT LOWER(preparedByEmail) AS email, MAX(preparedByName) AS name, currency,
                    COUNT(*) AS sent,
                    SUM(CASE WHEN status IN ('accepted','converted') THEN 1 ELSE 0 END) AS won,
                    SUM(CASE WHEN status IN ('accepted','converted') THEN totalPence ELSE 0 END) AS value,
                    SUM(CASE WHEN status IN ('accepted','converted') AND respondedAt IS NOT NULL AND respondedAt >= sentAt THEN TIMESTAMPDIFF(SECOND, sentAt, respondedAt) ELSE 0 END) AS secs,
                    SUM(CASE WHEN status IN ('accepted','converted') AND respondedAt IS NOT NULL AND respondedAt >= sentAt THEN 1 ELSE 0 END) AS timed
             FROM quotation WHERE sentAt >= ? AND sentAt < ?
             GROUP BY LOWER(preparedByEmail), currency`, [from, to]);
        const out = new Map<string, any>();
        for (const r of rows) {
            const k = String(r.email || '');
            const o = out.get(k) || { email: k, name: '', sent: 0, won: 0, wonByCurrency: {} as Record<string, number>, secs: 0, timed: 0 };
            o.name = o.name || String(r.name || '');
            o.sent += Number(r.sent || 0); o.won += Number(r.won || 0);
            o.secs += Number(r.secs || 0); o.timed += Number(r.timed || 0);
            const c = String(r.currency || 'GBP').toUpperCase();
            if (Number(r.value || 0)) o.wonByCurrency[c] = (o.wonByCurrency[c] || 0) + Number(r.value);
            out.set(k, o);
        }
        return [...out.values()].map(o => ({
            email: o.email, name: o.name, sent: o.sent, won: o.won,
            winRatePct: o.sent ? Math.round((o.won / o.sent) * 1000) / 10 : 0,
            wonByCurrency: Object.fromEntries(Object.entries(o.wonByCurrency).sort(([a], [b]) => a.localeCompare(b))),
            avgAcceptHours: o.timed ? Math.round((o.secs / o.timed / 3600) * 10) / 10 : null,
        })).sort((a, b) => (b.sent - a.sent) || a.email.localeCompare(b.email));
    }

    /** Per request source: quotes created in the range, sent, won, win rate (won of those sent), value won per currency. */
    async reportBySource(from: Date, to: Date): Promise<any[]> {
        this.requirePremium('Sales reports');
        const rows = await this.db.query(
            `SELECT requestSource, currency, COUNT(*) AS created,
                    SUM(CASE WHEN sentAt IS NOT NULL THEN 1 ELSE 0 END) AS sent,
                    SUM(CASE WHEN status IN ('accepted','converted') THEN 1 ELSE 0 END) AS won,
                    SUM(CASE WHEN status IN ('accepted','converted') THEN totalPence ELSE 0 END) AS value
             FROM quotation WHERE createdAt >= ? AND createdAt < ?
             GROUP BY requestSource, currency`, [from, to]);
        const out = new Map<string, any>();
        for (const r of rows) {
            const k = reportSource(String(r.requestSource || ''));
            const o = out.get(k) || { source: k, created: 0, sent: 0, won: 0, wonByCurrency: {} as Record<string, number> };
            o.created += Number(r.created || 0); o.sent += Number(r.sent || 0); o.won += Number(r.won || 0);
            const c = String(r.currency || 'GBP').toUpperCase();
            if (Number(r.value || 0)) o.wonByCurrency[c] = (o.wonByCurrency[c] || 0) + Number(r.value);
            out.set(k, o);
        }
        const order = ['form', 'product', 'cart', 'calculator', 'other', 'manual'];
        return [...out.values()].sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source)).map(o => ({
            ...o, winRatePct: o.sent ? Math.round((o.won / o.sent) * 1000) / 10 : 0,
        }));
    }

    static CSV_HEADERS = ['Reference', 'Status', 'Created (UTC)', 'Sent (UTC)', 'Opened (UTC)', 'Responded (UTC)', 'Valid until (UTC)', 'Paid (UTC)',
        'Customer', 'E-mail', 'Company', 'Phone', 'Prepared by', 'Prepared by e-mail', 'Source', 'Currency', 'Subtotal', 'Discount', 'VAT', 'Total',
        'Deposit', 'Balance', 'Accepted by', 'Order id', 'Revision of', 'Channel',
        // 0.12.0: appended, so the columns before them keep their positions.
        'PO number', 'VAT number',
        // 0.13.0: the part numbers of the quote's lines, in line order, separated by "; ".
        'Part number'];
    private static CSV_AMOUNTS = [16, 17, 18, 19, 20, 21];

    /** The CSV of quotes created in [from, to): a header line, then one line per quote (amounts as plain numbers, per row currency). */
    async reportCsv(from: Date, to: Date): Promise<string> {
        this.requirePremium('Sales reports');
        let csv = '﻿' + csvLine(QuotationProService.CSV_HEADERS);
        let last = 0;
        const iso = (v: any) => (v ? new Date(v).toISOString().replace('T', ' ').slice(0, 19) : '');
        for (;;) {
            const rows = await this.db.query(
                `SELECT q.*, d.depositPence AS proDeposit, d.balancePence AS proBalance, r.reference AS revisionRef
                 FROM quotation q
                 LEFT JOIN quotation_deposit d ON d.quoteId = q.id AND d.depositRef <> ''
                 LEFT JOIN quotation r ON r.id = q.revisionOf
                 WHERE q.createdAt >= ? AND q.createdAt < ? AND q.id > ? ORDER BY q.id LIMIT 500`, [from, to, last]);
            // The lines' part numbers for this batch, in one query.
            const ids = rows.map((r: any) => Number(r.id));
            const partRows = ids.length ? await this.db.query(
                `SELECT quoteId, partNumber FROM quotation_line WHERE quoteId IN (${ids.map(() => '?').join(',')}) AND partNumber IS NOT NULL AND partNumber <> '' ORDER BY quoteId, position`,
                ids).catch(() => []) : [];
            const partsOf = new Map<number, string[]>();
            for (const r of partRows) partsOf.set(Number(r.quoteId), [...(partsOf.get(Number(r.quoteId)) || []), String(r.partNumber)]);
            for (const q of rows) {
                last = Number(q.id);
                csv += csvLine([
                    q.reference, q.status, iso(q.createdAt), iso(q.sentAt), iso(q.viewedAt), iso(q.respondedAt), iso(q.validUntil), iso(q.paidAt),
                    q.customerName, q.customerEmail, q.customerCompany, q.customerPhone, q.preparedByName, q.preparedByEmail,
                    reportSource(String(q.requestSource || '')), q.currency,
                    csvAmount(q.subTotalPence), csvAmount(q.discountPence), csvAmount(q.vatPence), csvAmount(q.totalPence),
                    csvAmount(q.proDeposit), csvAmount(q.proBalance), q.acceptedBy, q.convertedOrderId || '', q.revisionRef || '', q.channelId,
                    q.poNumber || '', q.customerVatNumber || '',
                    (partsOf.get(Number(q.id)) || []).join('; '),
                ], QuotationProService.CSV_AMOUNTS);
            }
            if (rows.length < 500) break;
        }
        return csv;
    }

    /** The webhook event list for the settings screen. */
    static webhookEvents() { return WEBHOOK_EVENTS; }
}
