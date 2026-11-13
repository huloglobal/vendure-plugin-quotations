import { Injectable, OnModuleInit } from '@nestjs/common';
import {
    ChannelService,
    Logger,
    Order,
    OrderService,
    Permission,
    RequestContext,
    Surcharge,
    TransactionalConnection,
} from '@vendure/core';
import * as crypto from 'crypto';
import * as nodemailer from 'nodemailer';
import {
    adapterFor, LicenceStore, PurchaseClaimClient, PluginPrefs, WeeklyDigest, composeDigest, formatStat,
    describeLicence, smtpTransportFromEnv,
    DigestFormat, DigestInput, DigestMail, DigestStat, DigestTip, EvaluationState, LicenceStatus,
} from '@huloglobal/vendure-licence-sdk';

import { pickCatalogueSource, CatalogueSource } from './catalogue-search';
import { formatMoney, lineTotal, quoteTotals } from './pricing';
import { quoteVersion } from './quote-version';
import { orderLinesMatchQuote, quoteSurchargeFor } from './quote-total';
import { renderQuoteEmailText, renderQuoteEmailHtml } from './templates';
import {
    DEFAULT_CONFIG,
    QuoteChannelConfig,
    QuoteInput,
    QuoteLineInput,
    QuotationsPluginOptions,
    QuoteStatus,
    QuoteRequestInput,
    QuoteRequestLineInput,
} from './types';

const loggerCtx = 'Quotations';
const PLUGIN_ID = 'vendure-plugin-quotations';
const PLUGIN_NAME = 'Quotations';
const DAY_MS = 86_400_000;

/** What the free tier loses — shown on the admin banners and in the weekly report. */
export const PREMIUM_FEATURES = [
    'Send quotes and chasers by email',
    'Convert accepted quotes to orders',
    'Storefront quote requests with acknowledgement',
    'Expiry and chaser automation',
];

/** The usage figures this plugin reports (evaluation + heartbeat stats,
 *  weekly report, dashboard widget). Keys are stable; every value is a
 *  count, pence or percent for one period — never personal data. */
export const STAT_DEFS: { key: string; label: string; format: DigestFormat }[] = [
    { key: 'quotesCreated', label: 'quotes created', format: 'count' },
    { key: 'quotesSent', label: 'quotes sent', format: 'count' },
    { key: 'quotesAccepted', label: 'quotes accepted', format: 'count' },
    { key: 'valueWonPence', label: 'won from accepted quotes', format: 'pence' },
    { key: 'requestsReceived', label: 'quote requests received from your storefront', format: 'count' },
    { key: 'winRatePct', label: 'win rate on quotes sent', format: 'percent' },
];

export interface SetupItem {
    key: string;
    label: string;
    done: boolean;
    hint: string;
    tab?: string;
    url?: string;
    /** The item can be dismissed by the admin (stored as a pref). */
    dismissible?: boolean;
}

/** Hooks the plugin class supplies so the service never imports it. */
export interface DigestHooks {
    tier: () => 'paid' | 'trial' | 'free';
    licence: () => LicenceStatus | null;
    evalState: () => EvaluationState | null;
}

/** statuses a customer can still respond from */
const OPEN_STATUSES: QuoteStatus[] = ['sent', 'viewed'];
/** statuses an admin can still edit */
const EDITABLE_STATUSES: QuoteStatus[] = ['requested', 'draft', 'sent', 'viewed'];
/** public quote-request throttle: per client address, sliding hour */
const REQUESTS_PER_HOUR = 10;
/** request acknowledgements: at most one per recipient per day, and this many per hour per process */
const ACKS_PER_HOUR = 30;

@Injectable()
export class QuotationService implements OnModuleInit {
    private options: QuotationsPluginOptions = {};
    private licenceStore = new LicenceStore((sql, params, opts) =>
        adapterFor(this.connection.rawConnection).query(sql, params, opts));
    /** Small per-plugin settings (weekly report recipient, dismissed set-up items, trial lead). */
    readonly prefs = new PluginPrefs((sql, params, opts) =>
        adapterFor(this.connection.rawConnection).query(sql, params, opts), PLUGIN_ID);

    // Weekly report (hooks come from the plugin class, like the purchase claim).
    private digestHooks: DigestHooks | null = null;
    private weeklyDigest: WeeklyDigest | null = null;
    initDigest(hooks: DigestHooks): WeeklyDigest {
        this.digestHooks = hooks;
        if (!this.weeklyDigest) {
            this.weeklyDigest = new WeeklyDigest({
                pluginId: PLUGIN_ID, pluginName: PLUGIN_NAME, prefs: this.prefs,
                collect: (from, to) => this.collectDigest(from, to),
                send: (to, mail) => this.sendDigest(to, mail),
                defaultRecipient: () => this.digestDefaultRecipient(),
            });
        }
        return this.weeklyDigest;
    }
    digest(): WeeklyDigest | null { return this.weeklyDigest; }

    // Buy-from-admin auto-install (hooks are supplied by the controller so
    // this file never imports the plugin class).
    private purchaseClaim: PurchaseClaimClient | null = null;
    initPurchaseClaim(hooks: { packageName: string; instanceId: () => string | null; onLicence: (key: string) => Promise<boolean> }): PurchaseClaimClient {
        if (!this.purchaseClaim) {
            this.purchaseClaim = new PurchaseClaimClient({ ...hooks, query: (sql, params, opts) => this.db.query(sql, params, opts) });
        }
        return this.purchaseClaim;
    }

    constructor(
        private connection: TransactionalConnection,
        private channelService: ChannelService,
        private orderService: OrderService,
    ) {}

    private get db() { return adapterFor(this.connection.rawConnection); }

    setOptions(o: QuotationsPluginOptions) { this.options = o || {}; }
    getOptions() { return this.options; }

    async onModuleInit() {
        await this.ensureSchema();
        await this.licenceStore.ensureTable();
        await this.prefs.ensureTable();
    }

    async loadStoredLicenceKey(): Promise<string | null> { return this.licenceStore.load(PLUGIN_ID); }
    async storeLicenceKey(key: string): Promise<void> { return this.licenceStore.save(PLUGIN_ID, key); }
    async clearStoredLicenceKey(): Promise<void> { return this.licenceStore.clear(PLUGIN_ID); }

    // ── Schema ──────────────────────────────────────────────────────────
    async ensureSchema() {
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation_config (
                channelId INT PRIMARY KEY,
                numberPrefix VARCHAR(12) NOT NULL DEFAULT 'Q-',
                nextNumber INT NOT NULL DEFAULT 1,
                defaultValidityDays INT NOT NULL DEFAULT 30,
                defaultVatRate DECIMAL(5,2) NOT NULL DEFAULT 20,
                defaultTerms TEXT,
                businessName VARCHAR(190) NOT NULL DEFAULT '',
                replyTo VARCHAR(190) NOT NULL DEFAULT '',
                notifyEmail VARCHAR(190) NOT NULL DEFAULT '',
                currency VARCHAR(3) NOT NULL DEFAULT 'GBP',
                logoUrl VARCHAR(500) NOT NULL DEFAULT '',
                accentColor VARCHAR(16) NOT NULL DEFAULT '#1d4ed8',
                chaserEnabled TINYINT NOT NULL DEFAULT 1,
                chaserAfterDays INT NOT NULL DEFAULT 3,
                expiryReminderDays INT NOT NULL DEFAULT 3,
                emailSubject VARCHAR(255) NOT NULL DEFAULT '',
                emailBody TEXT
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation (
                id INT AUTO_INCREMENT PRIMARY KEY,
                channelId INT NOT NULL,
                reference VARCHAR(32) NOT NULL,
                status VARCHAR(16) NOT NULL DEFAULT 'draft',
                token VARCHAR(64) NOT NULL,
                customerId INT NULL,
                customerName VARCHAR(190) NOT NULL DEFAULT '',
                customerEmail VARCHAR(190) NOT NULL DEFAULT '',
                customerCompany VARCHAR(190) NOT NULL DEFAULT '',
                customerPhone VARCHAR(64) NOT NULL DEFAULT '',
                notes TEXT,
                internalNotes TEXT,
                terms TEXT,
                vatRate DECIMAL(5,2) NOT NULL DEFAULT 20,
                discountType VARCHAR(8) NOT NULL DEFAULT 'none',
                discountValue DECIMAL(12,2) NOT NULL DEFAULT 0,
                currency VARCHAR(3) NOT NULL DEFAULT 'GBP',
                validUntil DATETIME NULL,
                subTotalPence INT NOT NULL DEFAULT 0,
                discountPence INT NOT NULL DEFAULT 0,
                vatPence INT NOT NULL DEFAULT 0,
                totalPence INT NOT NULL DEFAULT 0,
                sentAt DATETIME NULL,
                viewedAt DATETIME NULL,
                respondedAt DATETIME NULL,
                acceptedBy VARCHAR(190) NOT NULL DEFAULT '',
                responseComment VARCHAR(1000) NOT NULL DEFAULT '',
                chaserSentAt DATETIME NULL,
                expiryReminderSentAt DATETIME NULL,
                convertedOrderId INT NULL,
                revisionOf INT NULL,
                createdBy VARCHAR(190) NOT NULL DEFAULT '',
                createdAt DATETIME NOT NULL,
                updatedAt DATETIME NOT NULL,
                INDEX idx_q_channel_status (channelId, status),
                INDEX idx_q_token (token),
                INDEX idx_q_reference (reference),
                INDEX idx_q_email (customerEmail)
            )`);
        // A duplicate reference must fail loudly rather than silently coexist.
        await this.db.query(`ALTER TABLE quotation ADD UNIQUE INDEX IF NOT EXISTS uq_q_channel_ref (channelId, reference)`).catch((e: any) => Logger.warn(`could not add unique reference index: ${e.message}`, loggerCtx));
        // expireOverdue / stats filter on status + validUntil without a channel.
        await this.db.query(`ALTER TABLE quotation ADD INDEX IF NOT EXISTS idx_q_status_valid (status, validUntil)`).catch(() => undefined);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS preparedByName VARCHAR(190) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS preparedByEmail VARCHAR(190) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS notifyOnView TINYINT NOT NULL DEFAULT 0`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS websiteUrl VARCHAR(300) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS phone VARCHAR(64) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS addressText VARCHAR(500) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS footerNote VARCHAR(500) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS acceptRequests TINYINT NOT NULL DEFAULT 1`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS requestAckBody TEXT NULL`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS requestMessage VARCHAR(2000) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS requestSource VARCHAR(64) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS requestedAt DATETIME NULL`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation_line (
                id INT AUTO_INCREMENT PRIMARY KEY,
                quoteId INT NOT NULL,
                position INT NOT NULL DEFAULT 0,
                productVariantId INT NULL,
                sku VARCHAR(64) NOT NULL DEFAULT '',
                description VARCHAR(500) NOT NULL DEFAULT '',
                quantity INT NOT NULL DEFAULT 1,
                unitPricePence INT NOT NULL DEFAULT 0,
                lineDiscountPercent DECIMAL(5,2) NOT NULL DEFAULT 0,
                totalPence INT NOT NULL DEFAULT 0,
                INDEX idx_ql_quote (quoteId)
            )`);
        await this.db.query(`
            CREATE TABLE IF NOT EXISTS quotation_event (
                id INT AUTO_INCREMENT PRIMARY KEY,
                quoteId INT NOT NULL,
                type VARCHAR(24) NOT NULL,
                detail VARCHAR(1000) NOT NULL DEFAULT '',
                actor VARCHAR(190) NOT NULL DEFAULT '',
                createdAt DATETIME NOT NULL,
                INDEX idx_qe_quote (quoteId, createdAt)
            )`);
    }

    // ── Config ──────────────────────────────────────────────────────────
    private rowToConfig(row: any, code?: string): QuoteChannelConfig {
        return {
            channelId: row.channelId,
            channelCode: code,
            numberPrefix: row.numberPrefix ?? DEFAULT_CONFIG.numberPrefix,
            nextNumber: Number(row.nextNumber ?? 1),
            defaultValidityDays: Number(row.defaultValidityDays ?? DEFAULT_CONFIG.defaultValidityDays),
            defaultVatRate: Number(row.defaultVatRate ?? DEFAULT_CONFIG.defaultVatRate),
            defaultTerms: row.defaultTerms ?? DEFAULT_CONFIG.defaultTerms,
            businessName: row.businessName ?? '',
            replyTo: row.replyTo ?? '',
            notifyEmail: row.notifyEmail ?? '',
            currency: row.currency ?? 'GBP',
            logoUrl: row.logoUrl ?? '',
            accentColor: row.accentColor ?? DEFAULT_CONFIG.accentColor,
            chaserEnabled: !!Number(row.chaserEnabled ?? 1),
            chaserAfterDays: Number(row.chaserAfterDays ?? 3),
            expiryReminderDays: Number(row.expiryReminderDays ?? 3),
            emailSubject: row.emailSubject || DEFAULT_CONFIG.emailSubject,
            emailBody: row.emailBody || DEFAULT_CONFIG.emailBody,
            notifyOnView: !!Number(row.notifyOnView ?? 0),
            websiteUrl: row.websiteUrl ?? '',
            phone: row.phone ?? '',
            addressText: row.addressText ?? '',
            footerNote: row.footerNote ?? '',
            acceptRequests: !!Number(row.acceptRequests ?? 1),
            requestAckBody: row.requestAckBody || DEFAULT_CONFIG.requestAckBody,
        };
    }

    async getConfig(channelId: number): Promise<QuoteChannelConfig> {
        const rows = await this.db.query(`SELECT * FROM quotation_config WHERE channelId = ?`, [channelId]);
        return rows.length ? this.rowToConfig(rows[0]) : { ...DEFAULT_CONFIG, channelId };
    }

    async getAllConfigs(): Promise<QuoteChannelConfig[]> {
        const channels = await this.db.query(`SELECT id AS channelId, code AS channelCode FROM channel ORDER BY id`);
        const rows = await this.db.query(`SELECT * FROM quotation_config`).catch(() => []);
        return channels.map((ch: any) => {
            const existing = rows.find((r: any) => r.channelId === ch.channelId);
            return existing ? this.rowToConfig(existing, ch.channelCode)
                : { ...DEFAULT_CONFIG, channelId: ch.channelId, channelCode: ch.channelCode };
        });
    }

    async saveConfig(c: QuoteChannelConfig): Promise<void> {
        await this.db.query(
            `INSERT INTO quotation_config (channelId, numberPrefix, nextNumber, defaultValidityDays, defaultVatRate, defaultTerms,
                businessName, replyTo, notifyEmail, currency, logoUrl, accentColor, chaserEnabled, chaserAfterDays,
                expiryReminderDays, emailSubject, emailBody, notifyOnView, websiteUrl, phone, addressText, footerNote,
                acceptRequests, requestAckBody)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE numberPrefix=VALUES(numberPrefix), defaultValidityDays=VALUES(defaultValidityDays),
                defaultVatRate=VALUES(defaultVatRate), defaultTerms=VALUES(defaultTerms), businessName=VALUES(businessName),
                replyTo=VALUES(replyTo), notifyEmail=VALUES(notifyEmail), currency=VALUES(currency), logoUrl=VALUES(logoUrl),
                accentColor=VALUES(accentColor), chaserEnabled=VALUES(chaserEnabled), chaserAfterDays=VALUES(chaserAfterDays),
                expiryReminderDays=VALUES(expiryReminderDays), emailSubject=VALUES(emailSubject), emailBody=VALUES(emailBody),
                notifyOnView=VALUES(notifyOnView), websiteUrl=VALUES(websiteUrl), phone=VALUES(phone),
                addressText=VALUES(addressText), footerNote=VALUES(footerNote),
                acceptRequests=VALUES(acceptRequests), requestAckBody=VALUES(requestAckBody)`,
            [c.channelId, c.numberPrefix || 'Q-', Math.max(1, Number(c.nextNumber) || 1),
             Math.max(1, Number(c.defaultValidityDays) || 30), Number(c.defaultVatRate) || 0, String(c.defaultTerms || '').slice(0, 4000),
             c.businessName || '', c.replyTo || '', c.notifyEmail || '', (c.currency || 'GBP').toUpperCase().slice(0, 3),
             c.logoUrl || '', c.accentColor || '#1d4ed8', c.chaserEnabled ? 1 : 0, Math.max(1, Number(c.chaserAfterDays) || 3),
             Math.max(0, Number(c.expiryReminderDays) || 0), String(c.emailSubject || '').slice(0, 300), String(c.emailBody || '').slice(0, 4000), c.notifyOnView ? 1 : 0,
             String(c.websiteUrl || '').slice(0, 300), String(c.phone || '').slice(0, 64),
             String(c.addressText || '').slice(0, 500), String(c.footerNote || '').slice(0, 500),
             c.acceptRequests === false ? 0 : 1, String(c.requestAckBody || '').slice(0, 4000)],
            { conflictColumns: ['channelId'] },
        );
    }

    // ── Reference numbering ─────────────────────────────────────────────
    /** Atomically claims the next quote number for a channel. */
    private async nextReference(channelId: number): Promise<string> {
        const cfg = await this.getConfig(channelId);
        // Make sure the config row exists (no-op when it does).
        await this.db.query(
            `INSERT INTO quotation_config (channelId, nextNumber) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE nextNumber = quotation_config.nextNumber`,
            [channelId, cfg.nextNumber], { conflictColumns: ['channelId'] });
        // Claim a number with a compare-and-set so two concurrent creates can
        // never read the same value (portable across MariaDB and Postgres).
        for (let attempt = 0; attempt < 20; attempt++) {
            const [row] = await this.db.query(`SELECT numberPrefix, nextNumber FROM quotation_config WHERE channelId = ?`, [channelId]);
            const current = Number(row?.nextNumber || 1);
            const res = await this.db.query(
                `UPDATE quotation_config SET nextNumber = ? WHERE channelId = ? AND nextNumber = ?`,
                [current + 1, channelId, current], { needAffected: true });
            if (Number(res?.affectedRows || 0) === 1) {
                const prefix = row?.numberPrefix || cfg.numberPrefix || 'Q-';
                return `${prefix}${new Date().getFullYear()}-${String(current).padStart(4, '0')}`;
            }
        }
        throw new Error('Could not allocate a quote number — please try again');
    }

    // ── CRUD ────────────────────────────────────────────────────────────
    private sanitizeLines(lines: QuoteLineInput[]): QuoteLineInput[] {
        return (lines || [])
            .filter(l => l && (l.description || l.productVariantId))
            .slice(0, 200)
            .map(l => ({
                productVariantId: l.productVariantId ? Number(l.productVariantId) : null,
                sku: String(l.sku || '').slice(0, 64),
                description: String(l.description || '').slice(0, 500),
                quantity: Math.max(1, Math.min(100000, Math.floor(Number(l.quantity) || 1))),
                unitPricePence: Math.max(0, Math.floor(Number(l.unitPricePence) || 0)),
                lineDiscountPercent: Math.min(100, Math.max(0, Number(l.lineDiscountPercent) || 0)),
            }));
    }

    async createQuote(channelId: number, input: QuoteInput, actor: string): Promise<any> {
        const cfg = await this.getConfig(channelId);
        const lines = this.sanitizeLines(input.lines);
        if (!lines.length) throw new Error('A quote needs at least one line');
        const vatRate = input.vatRate ?? cfg.defaultVatRate;
        const discountType = input.discountType || 'none';
        const discountValue = Number(input.discountValue || 0);
        const totals = quoteTotals(lines, discountType, discountValue, vatRate);
        const reference = await this.nextReference(channelId);
        const token = crypto.randomBytes(24).toString('hex');
        const validityDays = Math.max(1, Number(input.validityDays) || cfg.defaultValidityDays);
        const res = await this.db.query(
            `INSERT INTO quotation (channelId, reference, status, token, customerId, customerName, customerEmail,
                customerCompany, customerPhone, notes, internalNotes, terms, vatRate, discountType, discountValue,
                currency, validUntil, subTotalPence, discountPence, vatPence, totalPence, createdBy,
                preparedByName, preparedByEmail, createdAt, updatedAt)
             VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY), ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
            [channelId, reference, token, input.customerId || null,
             String(input.customerName || '').slice(0, 190), String(input.customerEmail || '').toLowerCase().slice(0, 190),
             String(input.customerCompany || '').slice(0, 190), String(input.customerPhone || '').slice(0, 64),
             String(input.notes || '').slice(0, 20_000), String(input.internalNotes || '').slice(0, 20_000), String(input.terms ?? cfg.defaultTerms ?? '').slice(0, 20_000),
             vatRate, discountType, discountValue, (input.currency || cfg.currency || 'GBP').toUpperCase().slice(0, 3),
             validityDays, totals.subTotalPence, totals.discountPence, totals.vatPence, totals.totalPence,
             actor.slice(0, 190),
             String((input as any).preparedByName || '').slice(0, 190), String((input as any).preparedByEmail || '').toLowerCase().slice(0, 190)],
            { needInsertId: true },
        );
        const quoteId = Number(res.insertId);
        await this.replaceLines(quoteId, lines);
        await this.logEvent(quoteId, 'created', `Quote ${reference} created`, actor);
        return this.getQuote(quoteId);
    }

    private async replaceLines(quoteId: number, lines: QuoteLineInput[]): Promise<void> {
        await this.db.query(`DELETE FROM quotation_line WHERE quoteId = ?`, [quoteId]);
        if (!lines.length) return;
        // One statement for all lines: the window in which a quote has partial lines is a single INSERT.
        const placeholders = lines.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(',');
        const params = lines.flatMap((l, pos) => [quoteId, pos, l.productVariantId || null, l.sku || '', l.description, l.quantity,
            l.unitPricePence, l.lineDiscountPercent || 0, lineTotal(l)]);
        await this.db.query(
            `INSERT INTO quotation_line (quoteId, position, productVariantId, sku, description, quantity, unitPricePence, lineDiscountPercent, totalPence)
             VALUES ${placeholders}`, params);
    }

    async updateQuote(quoteId: number, input: QuoteInput, actor: string): Promise<any> {
        const existing = await this.getQuote(quoteId);
        if (!existing) throw new Error('Quote not found');
        if (!EDITABLE_STATUSES.includes(existing.status)) {
            throw new Error(`A ${existing.status} quote can no longer be edited — create a revision instead`);
        }
        const lines = this.sanitizeLines(input.lines);
        if (!lines.length) throw new Error('A quote needs at least one line');
        const vatRate = input.vatRate ?? existing.vatRate;
        const discountType = input.discountType || 'none';
        const discountValue = Number(input.discountValue || 0);
        const totals = quoteTotals(lines, discountType, discountValue, vatRate);
        // Validity only moves when the editor actually sets it; a typo fix must not push expiry out.
        const newValidity = Number(input.validityDays);
        const touchValidity = Number.isFinite(newValidity) && newValidity > 0;
        await this.db.query(
            `UPDATE quotation SET customerId=?, customerName=?, customerEmail=?, customerCompany=?, customerPhone=?,
                notes=?, internalNotes=?, terms=?, vatRate=?, discountType=?, discountValue=?, currency=?,
                validUntil=${touchValidity ? 'DATE_ADD(NOW(), INTERVAL ? DAY)' : 'validUntil'},
                subTotalPence=?, discountPence=?, vatPence=?, totalPence=?,
                preparedByName=?, preparedByEmail=?, updatedAt=NOW()
             WHERE id = ?`,
            [input.customerId || null, String(input.customerName || '').slice(0, 190),
             String(input.customerEmail || '').toLowerCase().slice(0, 190), String(input.customerCompany || '').slice(0, 190),
             String(input.customerPhone || '').slice(0, 64), String(input.notes || '').slice(0, 20_000), String(input.internalNotes || '').slice(0, 20_000),
             String(input.terms ?? existing.terms ?? '').slice(0, 20_000), vatRate, discountType, discountValue,
             (input.currency || existing.currency).toUpperCase().slice(0, 3),
             ...(touchValidity ? [Math.max(1, Math.floor(newValidity))] : []),
             totals.subTotalPence, totals.discountPence, totals.vatPence, totals.totalPence,
             String((input as any).preparedByName || '').slice(0, 190), String((input as any).preparedByEmail || '').toLowerCase().slice(0, 190),
             quoteId]);
        await this.replaceLines(quoteId, lines);
        await this.logEvent(quoteId, 'updated', 'Quote updated', actor);
        return this.getQuote(quoteId);
    }

    async deleteQuote(quoteId: number): Promise<void> {
        const q = await this.getQuote(quoteId);
        if (!q) return;
        if (q.status !== 'draft' && q.status !== 'requested') throw new Error('Only draft quotes and requests can be deleted — cancel instead');
        await this.db.query(`DELETE FROM quotation_line WHERE quoteId = ?`, [quoteId]);
        await this.db.query(`DELETE FROM quotation_event WHERE quoteId = ?`, [quoteId]);
        await this.db.query(`DELETE FROM quotation WHERE id = ?`, [quoteId]);
    }

    async cancelQuote(quoteId: number, actor: string): Promise<any> {
        const q = await this.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        if (['accepted', 'converted'].includes(q.status)) throw new Error(`Cannot cancel an ${q.status} quote`);
        await this.db.query(`UPDATE quotation SET status='cancelled', updatedAt=NOW() WHERE id = ?`, [quoteId]);
        await this.logEvent(quoteId, 'cancelled', 'Quote cancelled', actor);
        return this.getQuote(quoteId);
    }

    async duplicateQuote(quoteId: number, actor: string, asRevision = false): Promise<any> {
        const q = await this.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        const created = await this.createQuote(q.channelId, {
            customerId: q.customerId, customerName: q.customerName, customerEmail: q.customerEmail,
            customerCompany: q.customerCompany, customerPhone: q.customerPhone,
            notes: q.notes, internalNotes: q.internalNotes, terms: q.terms,
            vatRate: q.vatRate, discountType: q.discountType, discountValue: q.discountValue,
            currency: q.currency, validityDays: 30,
            lines: q.lines.map((l: any) => ({
                productVariantId: l.productVariantId, sku: l.sku, description: l.description,
                quantity: l.quantity, unitPricePence: l.unitPricePence, lineDiscountPercent: l.lineDiscountPercent,
            })),
        }, actor);
        if (asRevision) {
            await this.db.query(`UPDATE quotation SET revisionOf = ? WHERE id = ?`, [quoteId, created.id]);
            // The superseded quote must not remain acceptable alongside its revision.
            const closed = await this.db.query(
                `UPDATE quotation SET status='cancelled', updatedAt=NOW() WHERE id = ? AND status IN ('draft','requested','sent','viewed')`,
                [quoteId], { needAffected: true });
            await this.logEvent(quoteId, Number(closed?.affectedRows || 0) ? 'cancelled' : 'duplicated',
                `Revision ${created.reference} created${Number(closed?.affectedRows || 0) ? ' — this quote is superseded' : ''}`, actor);
        } else {
            await this.logEvent(quoteId, 'duplicated', `Duplicated as ${created.reference}`, actor);
        }
        return this.getQuote(created.id);
    }

    async getQuote(quoteId: number): Promise<any | null> {
        const [q] = await this.db.query(`SELECT * FROM quotation WHERE id = ?`, [quoteId]).catch(() => []);
        if (!q) return null;
        q.lines = await this.db.query(`SELECT * FROM quotation_line WHERE quoteId = ? ORDER BY position`, [quoteId]);
        q.events = await this.db.query(`SELECT type, detail, actor, createdAt FROM quotation_event WHERE quoteId = ? ORDER BY createdAt DESC, id DESC LIMIT 50`, [quoteId]);
        return q;
    }

    async getQuoteByToken(token: string): Promise<any | null> {
        if (!/^[a-f0-9]{48}$/.test(token)) return null;
        const [q] = await this.db.query(`SELECT * FROM quotation WHERE token = ? LIMIT 1`, [token]).catch(() => []);
        if (!q) return null;
        q.lines = await this.db.query(`SELECT * FROM quotation_line WHERE quoteId = ? ORDER BY position`, [q.id]);
        return q;
    }

    async listQuotes(channelId: number | null, opts: { status?: string; search?: string; page?: number; perPage?: number }): Promise<any> {
        const where: string[] = [];
        const params: any[] = [];
        if (channelId) { where.push('channelId = ?'); params.push(channelId); }
        if (opts.status && opts.status !== 'all') { where.push('status = ?'); params.push(opts.status); }
        if (opts.search) {
            where.push('(reference LIKE ? OR customerName LIKE ? OR customerEmail LIKE ? OR customerCompany LIKE ?)');
            const like = `%${opts.search.slice(0, 100)}%`;
            params.push(like, like, like, like);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const perPage = Math.min(100, Math.max(5, Number(opts.perPage) || 25));
        const page = Math.max(1, Number(opts.page) || 1);
        const [count] = await this.db.query(`SELECT COUNT(*) AS n FROM quotation ${whereSql}`, params);
        const items = await this.db.query(
            `SELECT id, channelId, reference, status, customerName, customerEmail, customerCompany, totalPence, currency,
                    validUntil, sentAt, viewedAt, respondedAt, convertedOrderId, createdAt, updatedAt
             FROM quotation ${whereSql} ORDER BY id DESC LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`, params);
        return { items, totalItems: Number(count?.n || 0), page, perPage };
    }

    private async logEvent(quoteId: number, type: string, detail: string, actor = ''): Promise<void> {
        await this.db.query(
            `INSERT INTO quotation_event (quoteId, type, detail, actor, createdAt) VALUES (?, ?, ?, ?, NOW())`,
            [quoteId, type.slice(0, 24), detail.slice(0, 1000), actor.slice(0, 190)]).catch(() => undefined);
    }

    // ── Sending ─────────────────────────────────────────────────────────
    quoteUrl(token: string): string {
        const base = (this.options.publicBaseUrl || '').replace(/\/$/, '');
        return `${base}/quotations/quote/${token}`;
    }

    private smtpSettings() {
        if (this.options.smtp) return this.options.smtp;
        if (process.env.SMTP_SERVER && process.env.SMTP_USER) {
            return {
                host: process.env.SMTP_SERVER, port: Number(process.env.SMTP_PORT || 587),
                user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD || '',
                from: process.env.SMTP_FROM || process.env.SMTP_USER,
            };
        }
        return null;
    }

    private mailer: { key: string; transport: any } | null = null;

    /** One pooled transport per SMTP configuration, with sane timeouts (nodemailer defaults are 2 min / 10 min). */
    private transporter(smtp: { host: string; port: number; user: string; pass: string }) {
        const key = `${smtp.host}:${smtp.port}:${smtp.user}`;
        if (this.mailer?.key !== key) {
            try { this.mailer?.transport?.close?.(); } catch { /* ignore */ }
            this.mailer = {
                key,
                transport: nodemailer.createTransport({
                    host: smtp.host, port: smtp.port, secure: smtp.port === 465,
                    auth: { user: smtp.user, pass: smtp.pass },
                    pool: true, maxConnections: 2, maxMessages: 100,
                    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000,
                } as any),
            };
        }
        return this.mailer.transport;
    }

    /** sendMail with a hard deadline so a stuck SMTP host cannot hold a request or the cron. */
    private sendWithDeadline(transport: any, message: any, ms = 30_000): Promise<void> {
        let timer: any;
        return Promise.race([
            transport.sendMail(message).then(() => undefined),
            new Promise<void>((_, reject) => { timer = setTimeout(() => reject(new Error(`SMTP send timed out after ${ms / 1000}s`)), ms); }),
        ]).finally(() => clearTimeout(timer));
    }

    async sendQuote(quoteId: number, actor: string): Promise<{ ok: boolean; reason?: string }> {
        const q = await this.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        if (!q.customerEmail) return { ok: false, reason: 'The quote has no customer email' };
        if (['accepted', 'declined', 'converted', 'cancelled', 'expired'].includes(q.status)) {
            return { ok: false, reason: `A ${q.status} quote cannot be sent` };
        }
        const cfg = await this.getConfig(q.channelId);
        const res = await this.deliverEmail(q, cfg, 'quote');
        if (!res.ok) return res;
        await this.db.query(`UPDATE quotation SET status='sent', sentAt=NOW(), updatedAt=NOW() WHERE id = ?`, [quoteId]);
        await this.logEvent(quoteId, 'sent', `Sent to ${q.customerEmail}`, actor);
        return { ok: true };
    }

    private async deliverEmail(q: any, cfg: QuoteChannelConfig, kind: 'quote' | 'chaser' | 'expiry', overrideTo?: string): Promise<{ ok: boolean; reason?: string }> {
        const smtp = this.smtpSettings();
        if (!smtp) return { ok: false, reason: 'SMTP is not configured (SMTP_SERVER / SMTP_USER env or plugin options)' };
        const url = this.quoteUrl(q.token);
        const vars = {
            reference: q.reference,
            customerName: q.customerName || 'there',
            businessName: cfg.businessName || 'our team',
            staffName: q.preparedByName || cfg.businessName || 'our team',
            total: formatMoney(q.totalPence, q.currency),
            validUntil: q.validUntil ? new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
            quoteUrl: url,
        };
        let subject = cfg.emailSubject || DEFAULT_CONFIG.emailSubject;
        let body = cfg.emailBody || DEFAULT_CONFIG.emailBody;
        if (kind === 'chaser') {
            subject = `Reminder: quotation {{reference}} from {{businessName}}`;
            body = 'Hi {{customerName}},\n\nJust a gentle nudge — your quotation {{reference}} for {{total}} is waiting for you:\n\n{{quoteUrl}}\n\nIt stays valid until {{validUntil}}. Any questions, simply reply.\n\nBest regards,\n{{businessName}}';
        } else if (kind === 'expiry') {
            subject = `Your quotation {{reference}} expires soon`;
            body = 'Hi {{customerName}},\n\nA quick heads-up: quotation {{reference}} for {{total}} expires on {{validUntil}}.\n\nAccept it online here:\n\n{{quoteUrl}}\n\nIf the timing does not work, reply and we will extend it.\n\nBest regards,\n{{businessName}}';
        }
        const render = (t: string) => t.replace(/\{\{(\w+)\}\}/g, (_m, k) => (vars as any)[k] ?? '');
        try {
            const transporter = this.transporter(smtp);
            // Send as the member of staff who prepared the quote: their name
            // fronts the From header and replies go straight to them.
            const senderName = q.preparedByName
                ? (cfg.businessName ? `${q.preparedByName} — ${cfg.businessName}` : q.preparedByName)
                : (cfg.businessName || '');
            await this.sendWithDeadline(transporter, {
                from: senderName ? `"${senderName.replace(/"/g, "'")}" <${smtp.from}>` : smtp.from,
                to: overrideTo || q.customerEmail,
                replyTo: q.preparedByEmail || cfg.replyTo || undefined,
                subject: (overrideTo ? '[TEST] ' : '') + render(subject),
                text: renderQuoteEmailText(render(body)),
                html: renderQuoteEmailHtml(render(body), q, cfg, url),
            });
            return { ok: true };
        } catch (e: any) {
            return { ok: false, reason: e.message };
        }
    }

    /** Fire-and-forget notification to the merchant on accept/decline. */
    private async notifyMerchant(q: any, cfg: QuoteChannelConfig, subject: string, text: string): Promise<void> {
        const smtp = this.smtpSettings();
        // The preparing member of staff always hears about it; the channel
        // notify address is copied in when it differs.
        const targets = [...new Set([q.preparedByEmail, cfg.notifyEmail || cfg.replyTo].filter(Boolean))];
        const to = targets.join(', ');
        if (!smtp || !to) return;
        try {
            await this.sendWithDeadline(this.transporter(smtp), { from: smtp.from, to, subject, text });
        } catch (e: any) {
            Logger.warn(`merchant notification failed: ${e.message}`, loggerCtx);
        }
    }

    // ── Customer actions ────────────────────────────────────────────────
    async markViewed(token: string): Promise<any | null> {
        const q = await this.getQuoteByToken(token);
        if (!q) return null;
        if (q.status === 'sent') {
            // Conditional so two parallel first views produce one event and one notification.
            const res = await this.db.query(
                `UPDATE quotation SET status='viewed', viewedAt=COALESCE(viewedAt, NOW()), updatedAt=NOW() WHERE id = ? AND status='sent'`,
                [q.id], { needAffected: true });
            q.status = 'viewed';
            if (Number(res?.affectedRows || 0) === 1) {
                await this.logEvent(q.id, 'viewed', 'Opened by the customer', q.customerEmail);
                const cfg = await this.getConfig(q.channelId);
                if (cfg.notifyOnView) {
                    void this.notifyMerchant(q, cfg,
                        `Quote ${q.reference} was just opened`,
                        `${q.customerName} <${q.customerEmail}> opened quote ${q.reference} (${formatMoney(q.totalPence, q.currency)}) for the first time — a good moment to follow up.`);
                }
            }
        }
        return q;
    }

    /** `version` is the fingerprint the quote page embedded (see quote-version.ts); an acceptance must carry the current one. */
    async respond(token: string, action: 'accept' | 'decline', name: string, comment: string, version = ''): Promise<{ ok: boolean; reason?: string; quote?: any }> {
        const q = await this.getQuoteByToken(token);
        if (!q) return { ok: false, reason: 'Quote not found' };
        if (!OPEN_STATUSES.includes(q.status)) return { ok: false, reason: `This quote is ${q.status} and can no longer be responded to` };
        // One clock decides expiry: the database's, the same one the hourly sweep uses.
        const expired = await this.db.query(
            `UPDATE quotation SET status='expired', updatedAt=NOW() WHERE id = ? AND validUntil IS NOT NULL AND validUntil < NOW() AND status IN ('sent','viewed')`,
            [q.id], { needAffected: true });
        if (Number(expired?.affectedRows || 0) === 1) {
            await this.logEvent(q.id, 'expired', 'Response attempted after expiry');
            return { ok: false, reason: 'This quote has expired — contact us and we will refresh it' };
        }
        const cleanName = String(name || '').trim().slice(0, 190);
        const cleanComment = String(comment || '').trim().slice(0, 1000);
        if (action === 'accept' && !cleanName) return { ok: false, reason: 'Please type your name to accept — it acts as your signature' };
        if (action === 'accept' && String(version || '') !== quoteVersion(q)) {
            return { ok: false, reason: 'This quotation has changed since you opened it — please review the current version below and accept again.' };
        }
        const status = action === 'accept' ? 'accepted' : 'declined';
        // The total is re-checked in the same statement so an edit landing between the read and this write cannot be accepted unseen.
        const done = await this.db.query(
            `UPDATE quotation SET status=?, respondedAt=NOW(), acceptedBy=?, responseComment=?, updatedAt=NOW() WHERE id = ? AND status IN ('sent','viewed') AND totalPence = ?`,
            [status, action === 'accept' ? cleanName : '', cleanComment, q.id, Number(q.totalPence)], { needAffected: true });
        if (Number(done?.affectedRows || 0) !== 1) {
            const now = await this.getQuote(q.id);
            return { ok: false, reason: `This quote is ${now?.status || 'no longer open'} and can no longer be responded to` };
        }
        await this.logEvent(q.id, status, action === 'accept'
            ? `Accepted by "${cleanName}"${cleanComment ? ` — ${cleanComment}` : ''}`
            : `Declined${cleanComment ? ` — ${cleanComment}` : ''}`, q.customerEmail);
        const cfg = await this.getConfig(q.channelId);
        void this.notifyMerchant(q, cfg,
            `Quote ${q.reference} ${status} — ${formatMoney(q.totalPence, q.currency)}`,
            `${q.customerName} <${q.customerEmail}> ${status} quote ${q.reference} (${formatMoney(q.totalPence, q.currency)}).` +
            (action === 'accept' ? `\nSigned: ${cleanName}` : '') +
            (cleanComment ? `\nComment: ${cleanComment}` : '') +
            `\n\nAdmin: open the Quotations page to ${action === 'accept' ? 'convert it to an order' : 'follow up'}.`);
        return { ok: true, quote: await this.getQuote(q.id) };
    }

    // ── Conversion to a Vendure draft order ─────────────────────────────
    /**
     * Creates a draft Order from an accepted quote. Catalogue-linked lines
     * are added as real order lines; the difference between catalogue and
     * quoted pricing (plus any free-text lines) lands as a single
     * "Quotation …" surcharge, so the draft order total equals the quote
     * total exactly. The admin completes the draft as usual.
     */
    async convertToDraftOrder(ctx: RequestContext, quoteId: number, actor: string): Promise<{ ok: boolean; reason?: string; orderId?: number; orderCode?: string }> {
        const q = await this.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        if (q.status !== 'accepted') return { ok: false, reason: 'Only accepted quotes can be converted' };
        // The order belongs to the quote's channel and currency, not to whichever channel the admin has open.
        const channel: any = await this.channelService.findOne(ctx, q.channelId).catch(() => undefined);
        if (!channel) return { ok: false, reason: `The quote's channel (${q.channelId}) no longer exists` };
        const currency = String(q.currency || channel.defaultCurrencyCode).toUpperCase();
        const currencies: string[] = channel.availableCurrencyCodes?.length ? channel.availableCurrencyCodes : [channel.defaultCurrencyCode];
        if (currency !== channel.defaultCurrencyCode && !currencies.includes(currency)) {
            return { ok: false, reason: `Channel ${channel.code} does not sell in ${currency} — change the quote's currency or the channel's currencies first` };
        }
        const octx = String(ctx.channelId) === String(channel.id) && ctx.currencyCode === currency ? ctx : new RequestContext({
            req: ctx.req, apiType: ctx.apiType, channel, session: ctx.session, languageCode: ctx.languageCode,
            currencyCode: currency as any, isAuthorized: ctx.isAuthorized, authorizedAsOwnerOnly: ctx.authorizedAsOwnerOnly,
        });
        if (!octx.userHasPermissions([Permission.CreateOrder])) {
            return { ok: false, reason: `You need the CreateOrder permission on channel ${channel.code} to convert this quote` };
        }
        // Claim the quote before creating anything, so a double click or a retried request cannot make two draft orders.
        const claim = await this.db.query(`UPDATE quotation SET status='converted', updatedAt=NOW() WHERE id = ? AND status='accepted'`, [quoteId], { needAffected: true });
        if (Number(claim?.affectedRows || 0) !== 1) return { ok: false, reason: 'This quote is already being converted' };
        const revert = () => this.db.query(`UPDATE quotation SET status='accepted', updatedAt=NOW() WHERE id = ? AND status='converted' AND convertedOrderId IS NULL`, [quoteId]).catch(() => undefined);
        try {
            const draft = await this.orderService.createDraft(octx);
            for (const line of q.lines) {
                if (!line.productVariantId) continue;
                const result: any = await this.orderService.addItemToOrder(octx, draft.id, line.productVariantId, line.quantity);
                if (result?.errorCode) {
                    await revert();
                    return { ok: false, reason: `Could not add "${line.description}": ${result.message || result.errorCode}` };
                }
            }
            const fresh: any = await this.orderService.findOne(octx, draft.id);
            const surcharge = quoteSurchargeFor(q, { net: Number(fresh?.total || 0), gross: Number(fresh?.totalWithTax || 0) });
            if (surcharge) {
                await this.orderService.addSurchargeToOrder(octx, draft.id, {
                    description: `Quotation ${q.reference} pricing`,
                    listPrice: surcharge.listPrice,
                    listPriceIncludesTax: true,
                    sku: q.reference,
                    taxLines: surcharge.taxLines,
                } as any);
            }
            await this.db.query(`UPDATE quotation SET convertedOrderId=?, updatedAt=NOW() WHERE id = ?`, [draft.id, quoteId]);
            await this.logEvent(quoteId, 'converted', `Draft order ${fresh?.code || draft.id} created`, actor);
            return { ok: true, orderId: Number(draft.id), orderCode: fresh?.code };
        } catch (e: any) {
            await revert();
            Logger.error(`convert failed for quote ${quoteId}: ${e.message}`, loggerCtx);
            return { ok: false, reason: e.message };
        }
    }

    /**
     * Keep a converted draft order at the quoted price when it leaves Draft. Vendure 3.8+
     * recalculates every order on the transition to ArrangingPayment, so catalogue price or
     * promotion changes made after the conversion would otherwise move the total away from the
     * price the customer accepted. Called by the plugin's order process inside the transition's
     * transaction; re-balances the quote surcharge on the in-memory order, which Vendure saves.
     * Leaves orders alone that are not from a quote, or whose lines an admin has since changed.
     * Shipping is not part of a quote and is left as it is.
     */
    async keepQuotedTotal(ctx: RequestContext, order: Order): Promise<'not-a-quote' | 'unchanged' | 'lines-changed' | 'repriced'> {
        if (!order?.id) return 'not-a-quote';
        const [row] = await this.db.query(`SELECT id FROM quotation WHERE convertedOrderId = ? ORDER BY id DESC LIMIT 1`, [order.id]).catch(() => []);
        if (!row?.id) return 'not-a-quote';
        const q = await this.getQuote(Number(row.id));
        if (!q) return 'not-a-quote';
        const wantGross = Number(q.totalPence);
        const wantNet = Number(q.subTotalPence) - Number(q.discountPence);
        if (Number(order.subTotalWithTax) === wantGross && Number(order.subTotal) === wantNet) return 'unchanged';
        if (!orderLinesMatchQuote(order.lines || [], q.lines || [])) {
            Logger.info(`Order ${order.code} (quote ${q.reference}) no longer holds the quoted lines; its total follows the catalogue`, loggerCtx);
            return 'lines-changed';
        }
        const existing = (order.surcharges || []).find(s => s.sku === q.reference);
        const base = {
            net: Number(order.subTotal) - (existing ? existing.price : 0),
            gross: Number(order.subTotalWithTax) - (existing ? existing.priceWithTax : 0),
        };
        const next = quoteSurchargeFor(q, base);
        const repo = this.connection.getRepository(ctx, Surcharge);
        if (existing) {
            await repo.remove(existing);
            order.surcharges = order.surcharges.filter(s => s !== existing);
        }
        if (next) {
            const created = await repo.save(new Surcharge({
                description: `Quotation ${q.reference} pricing`,
                listPrice: next.listPrice,
                listPriceIncludesTax: true,
                sku: q.reference,
                taxLines: next.taxLines,
                order,
            } as any));
            order.surcharges = [...(order.surcharges || []), created];
        }
        await this.orderService.applyPriceAdjustments(ctx, order);
        const before = base.gross + (existing ? existing.priceWithTax : 0);
        await this.logEvent(Number(q.id), 'repriced',
            `Order ${order.code}: catalogue total moved at checkout (${before} -> ${base.gross + (next ? next.listPrice : 0)} incl. surcharge); quote surcharge re-balanced to keep ${wantGross}`, 'system');
        Logger.info(`Order ${order.code} kept at the quoted total of quote ${q.reference}`, loggerCtx);
        return 'repriced';
    }

    // ── Customer-initiated quote requests ───────────────────────────────
    private requestHits = new Map<string, number[]>();

    /** Sliding-window throttle for the public request endpoint. */
    private requestAllowed(clientKey: string): boolean {
        const now = Date.now();
        const hits = (this.requestHits.get(clientKey) || []).filter(t => now - t < 3600_000);
        if (hits.length >= REQUESTS_PER_HOUR) { this.requestHits.set(clientKey, hits); return false; }
        hits.push(now);
        this.requestHits.set(clientKey, hits);
        if (this.requestHits.size > 5000) {
            // Evict idle keys first; never wipe live counters (that let a flood reset everyone).
            for (const [k, v] of this.requestHits) if (!v.length || now - v[v.length - 1] > 3600_000) this.requestHits.delete(k);
            if (this.requestHits.size > 5000) {
                for (const k of Array.from(this.requestHits.keys()).slice(0, this.requestHits.size - 4000)) if (k !== clientKey) this.requestHits.delete(k);
            }
        }
        return true;
    }

    /** Resolve a storefront channel token (or nothing) to a channel id. */
    async channelIdForToken(token: string): Promise<number> {
        try {
            const ch: any = token
                ? await this.channelService.getChannelFromToken(token)
                : await this.channelService.getDefaultChannel();
            return Number(ch?.id) || 1;
        } catch {
            const ch: any = await this.channelService.getDefaultChannel().catch(() => null);
            return Number(ch?.id) || 1;
        }
    }

    /** Live catalogue lookup for requested lines (by variant id or SKU). */
    private async priceRequestedLines(channelId: number, lines: QuoteRequestLineInput[], lang = 'en'): Promise<QuoteLineInput[]> {
        const ids = [...new Set(lines.map(l => Number(l.productVariantId)).filter(n => Number.isInteger(n) && n > 0))];
        const skus = [...new Set(lines.map(l => String(l.sku || '').trim().slice(0, 64)).filter(Boolean))];
        let rows: any[] = [];
        if (ids.length || skus.length) {
            const conds: string[] = []; const params: any[] = [lang, channelId];
            if (ids.length) { conds.push(`pv.id IN (${ids.map(() => '?').join(',')})`); params.push(...ids); }
            if (skus.length) { conds.push(`pv.sku IN (${skus.map(() => '?').join(',')})`); params.push(...skus); }
            rows = await this.db.query(
                `SELECT pv.id AS productVariantId, pv.sku, COALESCE(pvt.name, pvt_en.name) AS name, pvp.price AS pricePence
                 FROM product_variant pv
                 LEFT JOIN product_variant_translation pvt ON pvt.\`baseId\` = pv.id AND pvt.\`languageCode\` = ?
                 LEFT JOIN product_variant_translation pvt_en ON pvt_en.\`baseId\` = pv.id AND pvt_en.\`languageCode\` = 'en'
                 JOIN product_variant_price pvp ON pvp.\`variantId\` = pv.id AND pvp.\`channelId\` = ?
                 WHERE pv.\`deletedAt\` IS NULL AND pv.enabled IS TRUE AND (${conds.join(' OR ')})`, params).catch((e: any) => { Logger.warn(`request pricing lookup failed: ${e?.message}`, loggerCtx); return []; });
        }
        const byId = new Map<number, any>(); const bySku = new Map<string, any>();
        for (const r of rows) {
            if (!byId.has(Number(r.productVariantId))) byId.set(Number(r.productVariantId), r);
            if (r.sku && !bySku.has(String(r.sku))) bySku.set(String(r.sku), r);
        }
        return lines.map(l => {
            const hit = byId.get(Number(l.productVariantId)) || bySku.get(String(l.sku || '').trim());
            const quantity = Math.max(1, Math.min(100000, Math.floor(Number(l.quantity) || 1)));
            return hit
                // Catalogue lines are described by the catalogue, never by the requester's text.
                ? { productVariantId: Number(hit.productVariantId), sku: String(hit.sku || ''), description: String(hit.name || hit.sku || 'Catalogue item').slice(0, 500), quantity, unitPricePence: Math.max(0, Math.floor(Number(hit.pricePence) || 0)) }
                : { productVariantId: null, sku: String(l.sku || '').slice(0, 64), description: String(l.description || l.sku || 'Requested item').slice(0, 500), quantity, unitPricePence: 0 };
        });
    }

    /**
     * Public entry point: a storefront (or any site) posts what the customer
     * wants; a `requested` quote lands in the admin inbox with catalogue
     * lines pre-priced at list, the merchant is notified and the customer
     * gets an acknowledgement carrying the reference. Never throws for
     * bots: honeypot hits look successful and persist nothing.
     */
    async createRequest(channelId: number, input: QuoteRequestInput, clientKey: string): Promise<{ ok: boolean; reference?: string; reason?: string }> {
        const cfg = await this.getConfig(channelId);
        if (!cfg.acceptRequests) return { ok: false, reason: 'Quote requests are not accepted on this channel' };
        if (input.website) return { ok: true, reference: '' };
        const email = String(input.email || '').trim().toLowerCase().slice(0, 190);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, reason: 'Please enter a valid email address' };
        if (!this.requestAllowed(clientKey || email) || !this.requestAllowed(`email:${email}`)) return { ok: false, reason: 'Too many requests — please try again later' };
        const message = String(input.message || '').trim().slice(0, 2000);
        const source = String(input.source || 'storefront').trim().slice(0, 64);
        const rawLines = Array.isArray(input.lines) ? input.lines.slice(0, 50) : [];
        let lines = await this.priceRequestedLines(channelId, rawLines.filter(l => l && (l.productVariantId || l.sku || l.description)));
        if (!lines.length) {
            if (!message) return { ok: false, reason: 'Tell us what you need a quote for' };
            lines = [{ productVariantId: null, sku: '', description: `Customer enquiry — see request: ${message.slice(0, 120)}`, quantity: 1, unitPricePence: 0 }];
        }
        const [existingCustomer] = await this.db.query(
            `SELECT id FROM customer WHERE \`emailAddress\` = ? AND \`deletedAt\` IS NULL LIMIT 1`, [email]).catch(() => []);
        const q = await this.createQuote(channelId, {
            customerId: existingCustomer?.id ? Number(existingCustomer.id) : null,
            customerName: String(input.name || '').trim().slice(0, 190) || email,
            customerEmail: email,
            customerCompany: String(input.company || '').trim().slice(0, 190),
            customerPhone: String(input.phone || '').trim().slice(0, 64),
            lines,
        }, `customer:${email}`);
        await this.db.query(
            `UPDATE quotation SET status='requested', requestMessage=?, requestSource=?, requestedAt=NOW(), updatedAt=NOW() WHERE id = ?`,
            [message, source, q.id]);
        await this.logEvent(q.id, 'requested', `Requested by the customer via ${source}${message ? ` — "${message.slice(0, 200)}"` : ''}`, email);
        const summary = lines.map(l => `${l.quantity} × ${l.description}${l.unitPricePence ? ` @ ${formatMoney(l.unitPricePence, q.currency)}` : ''}`).join('\n');
        const indicative = lines.some(l => l.unitPricePence > 0) ? ` — indicative ${formatMoney(q.totalPence, q.currency)} at list` : '';
        void this.notifyMerchant(q, cfg,
            `New quote request ${q.reference} from ${q.customerCompany || q.customerName}`,
            `${q.customerName} <${email}>${q.customerCompany ? ` (${q.customerCompany})` : ''}${q.customerPhone ? `, ${q.customerPhone}` : ''} asked for a quote via ${source}${indicative}.\n\n` +
            `${summary}\n\n${message ? `Message:\n${message}\n\n` : ''}Admin: open Quotations → ${q.reference}, price it and click Send.`);
        // The endpoint is public, so the acknowledgement must not relay anything the requester typed (name,
        // free-text lines, message) to an address they chose: it lists catalogue lines by their catalogue name only.
        const catalogueLines = lines.filter(l => l.productVariantId && l.unitPricePence > 0);
        const others = lines.length - catalogueLines.length;
        const ackSummary = [
            ...catalogueLines.map(l => `${l.quantity} × ${l.description}`),
            ...(others ? [`${others} further item${others === 1 ? '' : 's'} for us to price`] : []),
        ].join('\n');
        void this.sendRequestAck(q, cfg, ackSummary).catch((e: any) => Logger.warn(`request acknowledgement failed: ${e?.message}`, loggerCtx));
        return { ok: true, reference: q.reference };
    }

    private ackSentAt = new Map<string, number>();
    private ackHour = { hour: -1, n: 0 };

    /** One acknowledgement per recipient per day (in memory, and across restarts/processes via the event log) and a per-process hourly cap. */
    private async ackAllowed(email: string): Promise<boolean> {
        const now = Date.now();
        const last = this.ackSentAt.get(email);
        if (last && now - last < DAY_MS) return false;
        const hour = Math.floor(now / 3600_000);
        if (this.ackHour.hour !== hour) this.ackHour = { hour, n: 0 };
        if (this.ackHour.n >= ACKS_PER_HOUR) return false;
        // Reserve before the first await so concurrent requests for one address cannot both pass.
        this.ackSentAt.set(email, now);
        this.ackHour.n++;
        if (this.ackSentAt.size > 5000) for (const [k, t] of this.ackSentAt) if (now - t >= DAY_MS) this.ackSentAt.delete(k);
        const [row] = await this.db.query(
            `SELECT COUNT(*) AS n FROM quotation_event e JOIN quotation q ON q.id = e.quoteId
             WHERE q.customerEmail = ? AND e.type = 'ack' AND e.createdAt > DATE_SUB(NOW(), INTERVAL 1 DAY)`,
            [email]).catch(() => [{ n: 0 }]);
        return Number(row?.n || 0) === 0;
    }

    /** Best-effort acknowledgement to the customer (never fails the request). */
    private async sendRequestAck(q: any, cfg: QuoteChannelConfig, summary: string): Promise<void> {
        const smtp = this.smtpSettings();
        if (!smtp || !cfg.requestAckBody) return;
        const to = String(q.customerEmail || '').toLowerCase();
        if (!to || !(await this.ackAllowed(to))) return;
        const vars: Record<string, string> = {
            // Not the requester-supplied name: anyone can post any name for any address.
            customerName: 'there', reference: q.reference, businessName: cfg.businessName || '', summary,
        };
        const text = String(cfg.requestAckBody).replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k) => vars[k] ?? '');
        try {
            const transporter = this.transporter(smtp);
            await this.sendWithDeadline(transporter, {
                from: cfg.businessName ? `"${cfg.businessName.replace(/"/g, '')}" <${smtp.from}>` : smtp.from,
                to,
                replyTo: cfg.replyTo || cfg.notifyEmail || undefined,
                subject: `We've received your quote request (${q.reference})`,
                text,
            });
            await this.logEvent(q.id, 'ack', `Acknowledgement emailed to ${q.customerEmail}`);
        } catch (e: any) {
            Logger.warn(`request acknowledgement failed: ${e.message}`, loggerCtx);
        }
    }

    // ── Product search for the editor ───────────────────────────────────
    /** Per channel+language: which catalogue the search reads (see catalogue-search.ts); re-checked every minute. */
    private catalogueSources = new Map<string, { at: number; pick: CatalogueSource }>();

    private async catalogueSource(channelId: number, lang: string): Promise<CatalogueSource> {
        const key = `${channelId}:${lang}`;
        const hit = this.catalogueSources.get(key);
        if (hit && Date.now() - hit.at < 60_000) return hit.pick;
        // Missing table (no default search plugin) or any other failure → live variant tables.
        const langs = await this.db.query(
            `SELECT DISTINCT \`languageCode\` AS languageCode FROM search_index_item WHERE \`channelId\` = ? AND \`languageCode\` IN (?, 'en')`,
            [channelId, lang]).catch(() => []);
        const pick = pickCatalogueSource(langs, lang);
        if (this.catalogueSources.size > 200) this.catalogueSources.clear();
        this.catalogueSources.set(key, { at: Date.now(), pick });
        return pick;
    }

    async searchVariants(channelId: number, term: string, lang = 'en'): Promise<any[]> {
        const t = String(term || '').slice(0, 80);
        const pick = await this.catalogueSource(channelId, lang);
        // SKU matches by prefix so the index can help; names still match anywhere.
        if (pick.source === 'index') {
            // The search index already carries the translated variant name per channel and language, so no
            // translation joins; the variant row is still checked so a stale index cannot offer a deleted or
            // disabled variant, and the price comes from the same channel price row as the fallback query.
            const rows = await this.db.query(
                `SELECT si.\`productVariantId\` AS productVariantId, si.sku, si.\`productVariantName\` AS name, pvp.price AS pricePence
                 FROM search_index_item si
                 JOIN product_variant pv ON pv.id = si.\`productVariantId\` AND pv.\`deletedAt\` IS NULL AND pv.enabled IS TRUE
                 JOIN product_variant_price pvp ON pvp.\`variantId\` = si.\`productVariantId\` AND pvp.\`channelId\` = si.\`channelId\`
                 WHERE si.\`channelId\` = ? AND si.\`languageCode\` = ? AND si.enabled IS TRUE
                   AND (si.\`productVariantName\` LIKE ? OR si.sku LIKE ?)
                 ORDER BY name ASC LIMIT 20`,
                [channelId, pick.languageCode, `%${t}%`, `${t}%`]).catch((e: any) => { Logger.warn(`variant search (index) failed: ${e?.message}`, loggerCtx); return null; });
            if (rows) return rows;
        }
        return this.db.query(
            `SELECT pv.id AS productVariantId, pv.sku, COALESCE(pvt.name, pvt_en.name) AS name, pvp.price AS pricePence
             FROM product_variant pv
             LEFT JOIN product_variant_translation pvt ON pvt.\`baseId\` = pv.id AND pvt.\`languageCode\` = ?
             LEFT JOIN product_variant_translation pvt_en ON pvt_en.\`baseId\` = pv.id AND pvt_en.\`languageCode\` = 'en'
             JOIN product_variant_price pvp ON pvp.\`variantId\` = pv.id AND pvp.\`channelId\` = ?
             WHERE pv.\`deletedAt\` IS NULL AND pv.enabled IS TRUE AND (COALESCE(pvt.name, pvt_en.name) LIKE ? OR pv.sku LIKE ?)
             ORDER BY name ASC LIMIT 20`,
            [lang, channelId, `%${t}%`, `${t}%`]).catch((e: any) => { Logger.warn(`variant search failed: ${e?.message}`, loggerCtx); return []; });
    }

    /** Administrators for the "send as" picker. */
    async searchStaff(term: string): Promise<any[]> {
        const like = `%${String(term || '').slice(0, 80)}%`;
        return this.db.query(
            `SELECT a.\`firstName\` AS firstName, a.\`lastName\` AS lastName, a.\`emailAddress\` AS emailAddress, u.id AS userId
             FROM administrator a JOIN \`user\` u ON u.id = a.\`userId\`
             WHERE a.\`deletedAt\` IS NULL AND (a.\`firstName\` LIKE ? OR a.\`lastName\` LIKE ? OR a.\`emailAddress\` LIKE ?)
             ORDER BY a.\`firstName\` ASC LIMIT 20`,
            [like, like, like]).catch(() => []);
    }

    /** The signed-in administrator, for defaulting the "send as" picker. */
    async staffForUser(userId: number): Promise<{ name: string; email: string } | null> {
        const [row] = await this.db.query(
            `SELECT a.\`firstName\` AS firstName, a.\`lastName\` AS lastName, a.\`emailAddress\` AS emailAddress FROM administrator a WHERE a.\`userId\` = ? AND a.\`deletedAt\` IS NULL LIMIT 1`,
            [userId]).catch(() => []);
        if (!row) return null;
        return { name: [row.firstName, row.lastName].filter(Boolean).join(' '), email: row.emailAddress };
    }

    /** Existing Vendure customers for the editor's customer picker. */
    async searchCustomers(term: string): Promise<any[]> {
        const like = `%${String(term || '').slice(0, 80)}%`;
        return this.db.query(
            `SELECT id AS customerId, \`firstName\` AS firstName, \`lastName\` AS lastName, \`emailAddress\` AS emailAddress, \`phoneNumber\` AS phoneNumber,
                    (SELECT company FROM address WHERE \`customerId\` = customer.id AND company <> '' LIMIT 1) AS company
             FROM customer
             WHERE \`deletedAt\` IS NULL AND (\`firstName\` LIKE ? OR \`lastName\` LIKE ? OR \`emailAddress\` LIKE ?)
             ORDER BY \`lastName\` ASC LIMIT 20`,
            [like, like, like]).catch(() => []);
    }

    /** Send the real quote email to a staff address instead of the customer. */
    async testSend(quoteId: number, to: string): Promise<{ ok: boolean; reason?: string }> {
        const q = await this.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        const cfg = await this.getConfig(q.channelId);
        return this.deliverEmail(q, cfg, 'quote', to);
    }

    /** The customer email, rendered for preview. */
    async previewEmail(quoteId: number): Promise<{ ok: boolean; html?: string; reason?: string }> {
        const q = await this.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        const cfg = await this.getConfig(q.channelId);
        const url = this.quoteUrl(q.token);
        const vars: any = {
            reference: q.reference, customerName: q.customerName || 'there',
            businessName: cfg.businessName || 'our team',
            staffName: q.preparedByName || cfg.businessName || 'our team',
            total: formatMoney(q.totalPence, q.currency),
            validUntil: q.validUntil ? new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
            quoteUrl: url,
        };
        const render = (t: string) => t.replace(/\{\{(\w+)\}\}/g, (_m, k) => vars[k] ?? '');
        return { ok: true, html: renderQuoteEmailHtml(render(cfg.emailBody || DEFAULT_CONFIG.emailBody), q, cfg, url) };
    }

    /** Extend an open (or expired) quote's validity; expired quotes revive. */
    async extendValidity(quoteId: number, days: number, actor: string): Promise<any> {
        const q = await this.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        if (!['sent', 'viewed', 'expired', 'draft'].includes(q.status)) {
            throw new Error(`A ${q.status} quote cannot be extended`);
        }
        const d = Math.min(365, Math.max(1, Math.floor(Number(days) || 30)));
        const revived = q.status === 'expired';
        await this.db.query(
            `UPDATE quotation SET validUntil = DATE_ADD(NOW(), INTERVAL ? DAY),
                status = ?, expiryReminderSentAt = NULL, updatedAt = NOW() WHERE id = ?`,
            [d, revived ? 'sent' : q.status, quoteId]);
        await this.logEvent(quoteId, 'updated', `Validity extended by ${d} day(s)${revived ? ' — expired quote revived' : ''}`, actor);
        return this.getQuote(quoteId);
    }

    /** Internal staff comment on the activity trail (never customer-visible). */
    async addComment(quoteId: number, text: string, actor: string): Promise<any> {
        const q = await this.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        const clean = String(text || '').trim().slice(0, 1000);
        if (!clean) throw new Error('Comment is empty');
        await this.logEvent(quoteId, 'comment', clean, actor);
        return this.getQuote(quoteId);
    }

    // ── Crons ───────────────────────────────────────────────────────────
    async expireOverdue(): Promise<number> {
        const res = await this.db.query(
            `UPDATE quotation SET status='expired', updatedAt=NOW()
             WHERE status IN ('sent','viewed') AND validUntil IS NOT NULL AND validUntil < NOW()`,
            undefined, { needAffected: true });
        const n = Number(res?.affectedRows || 0);
        if (n) Logger.info(`marked ${n} quote(s) expired`, loggerCtx);
        return n;
    }

    async runChasers(): Promise<{ chasers: number; expiryReminders: number }> {
        const out = { chasers: 0, expiryReminders: 0 };
        const configs = await this.getAllConfigs();
        for (const cfg of configs) {
            if (cfg.chaserEnabled) {
                const rows = await this.db.query(
                    `SELECT * FROM quotation
                     WHERE channelId = ? AND status = 'sent' AND chaserSentAt IS NULL
                       AND sentAt IS NOT NULL AND sentAt < DATE_SUB(NOW(), INTERVAL ? DAY)
                       AND (validUntil IS NULL OR validUntil > NOW()) LIMIT 25`,
                    [cfg.channelId, cfg.chaserAfterDays]);
                for (const r of rows) {
                    const res = await this.deliverEmail(r, cfg, 'chaser');
                    if (res.ok) {
                        await this.db.query(`UPDATE quotation SET chaserSentAt=NOW() WHERE id = ?`, [r.id]);
                        await this.logEvent(r.id, 'chaser_sent', 'Unopened-quote reminder emailed');
                        out.chasers++;
                    }
                }
            }
            if (cfg.expiryReminderDays > 0) {
                const rows = await this.db.query(
                    `SELECT * FROM quotation
                     WHERE channelId = ? AND status IN ('sent','viewed') AND expiryReminderSentAt IS NULL
                       AND validUntil IS NOT NULL AND validUntil > NOW()
                       AND validUntil < DATE_ADD(NOW(), INTERVAL ? DAY) LIMIT 25`,
                    [cfg.channelId, cfg.expiryReminderDays]);
                for (const r of rows) {
                    const res = await this.deliverEmail(r, cfg, 'expiry');
                    if (res.ok) {
                        await this.db.query(`UPDATE quotation SET expiryReminderSentAt=NOW() WHERE id = ?`, [r.id]);
                        await this.logEvent(r.id, 'expiry_reminder_sent', 'Expiry reminder emailed');
                        out.expiryReminders++;
                    }
                }
            }
        }
        return out;
    }

    // ── Stats ───────────────────────────────────────────────────────────
    async stats(channelId: number | null): Promise<any> {
        const where = channelId ? 'WHERE channelId = ?' : '';
        const params = channelId ? [channelId] : [];
        const byStatus = await this.db.query(
            `SELECT status, COUNT(*) AS n, SUM(totalPence) AS value FROM quotation ${where} GROUP BY status`, params);
        const [resp] = await this.db.query(
            `SELECT COUNT(*) AS n, AVG(TIMESTAMPDIFF(SECOND, sentAt, respondedAt)) AS avgSeconds
             FROM quotation ${where ? where + ' AND' : 'WHERE'} respondedAt IS NOT NULL AND sentAt IS NOT NULL`, params);
        const [last30] = await this.db.query(
            `SELECT COUNT(*) AS sent, SUM(CASE WHEN status IN ('accepted','converted') THEN 1 ELSE 0 END) AS won
             FROM quotation ${where ? where + ' AND' : 'WHERE'} sentAt > DATE_SUB(NOW(), INTERVAL 30 DAY)`, params);
        const sent30 = Number(last30?.sent || 0);
        const [req] = await this.db.query(
            `SELECT COUNT(*) AS n, MIN(requestedAt) AS oldest FROM quotation ${where ? where + ' AND' : 'WHERE'} status = 'requested'`, params);
        // Value won: quotes the customer accepted in the last 30 days (by response date, not send date).
        const [won30] = await this.db.query(
            `SELECT SUM(CASE WHEN status IN ('accepted','converted') THEN totalPence ELSE 0 END) AS wonPence,
                    SUM(CASE WHEN status IN ('accepted','converted') THEN 1 ELSE 0 END) AS accepted
             FROM quotation ${where ? where + ' AND' : 'WHERE'} respondedAt > DATE_SUB(NOW(), INTERVAL 30 DAY)`, params).catch(() => [null]);
        return {
            byStatus,
            requests: { open: Number(req?.n || 0), oldestAt: req?.oldest || null },
            avgResponseHours: resp?.avgSeconds ? Math.round(Number(resp.avgSeconds) / 360) / 10 : null,
            last30: {
                sent: sent30, won: Number(last30?.won || 0),
                winRate: sent30 ? Math.round((Number(last30?.won || 0) / sent30) * 100) : null,
                valueWonPence: Number(won30?.wonPence || 0), accepted: Number(won30?.accepted || 0),
            },
        };
    }

    // ── Usage figures (evaluation + heartbeat stats, weekly report, widget) ──
    /**
     * Counts for one period `[from, to)`:
     *  - quotesCreated / quotesSent / requestsReceived — by their own timestamp
     *  - quotesAccepted + valueWonPence — accepted (or since converted) with the
     *    customer's response inside the period
     *  - winRatePct — of the quotes *sent* in the period, the share accepted so far
     * Every event also bumps `updatedAt`, so the scan is bounded by it.
     */
    async periodStats(from: Date, to: Date): Promise<Record<string, number>> {
        try {
            const [row] = await this.db.query(
                `SELECT SUM(CASE WHEN createdAt >= ? AND createdAt < ? THEN 1 ELSE 0 END) AS created,
                        SUM(CASE WHEN sentAt >= ? AND sentAt < ? THEN 1 ELSE 0 END) AS sent,
                        SUM(CASE WHEN sentAt >= ? AND sentAt < ? AND status IN ('accepted','converted') THEN 1 ELSE 0 END) AS sentWon,
                        SUM(CASE WHEN respondedAt >= ? AND respondedAt < ? AND status IN ('accepted','converted') THEN 1 ELSE 0 END) AS accepted,
                        SUM(CASE WHEN respondedAt >= ? AND respondedAt < ? AND status IN ('accepted','converted') THEN totalPence ELSE 0 END) AS wonPence,
                        SUM(CASE WHEN requestedAt >= ? AND requestedAt < ? THEN 1 ELSE 0 END) AS requests
                 FROM quotation WHERE updatedAt >= ?`,
                [from, to, from, to, from, to, from, to, from, to, from, to, from]);
            const n = (v: any) => Number(v || 0);
            const sent = n(row?.sent);
            return {
                quotesCreated: n(row?.created),
                quotesSent: sent,
                quotesAccepted: n(row?.accepted),
                valueWonPence: n(row?.wonPence),
                requestsReceived: n(row?.requests),
                winRatePct: sent ? Math.round((n(row?.sentWon) / sent) * 1000) / 10 : 0,
            };
        } catch (e: any) {
            Logger.warn(`period stats failed: ${e?.message}`, loggerCtx);
            return {};
        }
    }

    /** Anonymous aggregates for the last 30 days — the evaluation reminder
     *  emails and the daily heartbeat. Numbers only, never personal data. */
    async evalStats(): Promise<Record<string, number>> {
        const now = new Date();
        return this.periodStats(new Date(now.getTime() - 30 * DAY_MS), now);
    }

    private toDigestStats(current: Record<string, number>, previous?: Record<string, number>): DigestStat[] {
        return STAT_DEFS.map(d => ({
            key: d.key, label: d.label, format: d.format,
            value: Number(current[d.key] || 0),
            previous: previous ? Number(previous[d.key] || 0) : null,
        }));
    }

    /** Top three non-zero 30-day figures, formatted for the admin banner. */
    async recentStats(): Promise<{ label: string; value: string }[]> {
        const stats = this.toDigestStats(await this.evalStats());
        return stats.filter(s => s.value > 0).slice(0, 3).map(s => ({ label: s.label, value: formatStat(s) }));
    }

    /** Three headline figures for the dashboard widget (last 7 days). */
    async widgetStats(): Promise<{ label: string; value: string }[]> {
        const now = new Date();
        const s = await this.periodStats(new Date(now.getTime() - 7 * DAY_MS), now);
        const stat = (key: string, label: string): { label: string; value: string } => {
            const def = STAT_DEFS.find(d => d.key === key)!;
            return { label, value: formatStat({ key, label, format: def.format, value: Number(s[key] || 0) }) };
        };
        return [stat('quotesSent', 'Quotes sent'), stat('quotesAccepted', 'Accepted'), stat('valueWonPence', 'Value won')];
    }

    // ── Set-up checklist ────────────────────────────────────────────────
    private adminUrl(): string | null {
        const base = (this.options.publicBaseUrl || '').replace(/\/$/, '');
        return base ? `${base}/admin/extensions/quotations` : null;
    }

    /** Real checks against config, env and the quote table — drives the
     *  card on the admin landing page and the weekly report's tips. */
    async setupChecklist(): Promise<{ items: SetupItem[]; complete: boolean }> {
        const configs = await this.db.query(`SELECT channelId, businessName, logoUrl, replyTo, notifyEmail FROM quotation_config`).catch(() => []);
        const [sentRow] = await this.db.query(`SELECT id FROM quotation WHERE sentAt IS NOT NULL LIMIT 1`).catch(() => []);
        const [requestRow] = await this.db.query(`SELECT id FROM quotation WHERE requestedAt IS NOT NULL LIMIT 1`).catch(() => []);
        const prefs = await this.prefs.all();
        const adminUrl = this.adminUrl();
        const docs = 'https://huloglobal.com/vendure-plugins/quotations/';
        const items: SetupItem[] = [
            {
                key: 'smtp', label: 'Connect an email server', done: !!this.smtpSettings(),
                hint: 'Quotes, chasers and acknowledgements are emailed over SMTP. Set SMTP_SERVER, SMTP_USER, SMTP_PASSWORD and SMTP_FROM in the host environment (or pass smtp in QuotationsPlugin.init()).',
                url: docs,
            },
            {
                key: 'contact', label: 'Add a reply-to and notification address',
                done: configs.some((c: any) => String(c.replyTo || '').trim() || String(c.notifyEmail || '').trim()),
                hint: 'Settings → Branding & contact: the reply-to address receives customer replies; the notify address hears about every acceptance, decline and storefront request.',
                tab: 'settings',
            },
            {
                key: 'branding', label: 'Save your business name and logo',
                done: configs.some((c: any) => String(c.businessName || '').trim() || String(c.logoUrl || '').trim()),
                hint: 'Settings → Branding & contact: the business name fronts the email and the quote page; the logo and accent colour make it yours.',
                tab: 'settings',
            },
            {
                key: 'requests', label: 'Take quote requests from your storefront',
                done: !!requestRow || prefs['setup.requests.dismissed'] === '1',
                hint: 'Post from a basket, product page or form to POST /quotations/request and requests land here pre-priced (snippet in the README). Dismiss this if you only quote by hand.',
                tab: 'settings', url: docs, dismissible: true,
            },
            {
                key: 'firstSend', label: 'Send your first quote', done: !!sentRow,
                hint: 'Click New quote, pick a customer and some catalogue lines, then Send to customer. The customer accepts or declines online and you convert the win to an order.',
                tab: 'editor',
            },
        ];
        if (adminUrl) for (const it of items) if (!it.url) it.url = adminUrl;
        return { items, complete: items.every(i => i.done) };
    }

    async dismissSetupItem(key: string): Promise<boolean> {
        const { items } = await this.setupChecklist();
        const item = items.find(i => i.key === key);
        if (!item?.dismissible) return false;
        await this.prefs.set(`setup.${key}.dismissed`, '1');
        return true;
    }

    // ── Weekly report ───────────────────────────────────────────────────
    private async collectDigest(from: Date, to: Date): Promise<Omit<DigestInput, 'periodStart' | 'periodEnd' | 'pluginName' | 'shortId'>> {
        const hooks = this.digestHooks;
        const [current, previous, setup] = await Promise.all([
            this.periodStats(from, to),
            this.periodStats(new Date(from.getTime() - (to.getTime() - from.getTime())), from),
            this.setupChecklist(),
        ]);
        const adminUrl = this.adminUrl();
        const tips: DigestTip[] = setup.items.filter(i => !i.done).slice(0, 3)
            .map(i => ({ title: i.label, body: i.hint, url: i.url || adminUrl || undefined, linkLabel: i.url && i.url !== adminUrl ? 'Read how' : 'Open in Admin' }));
        let storeName: string | null = null;
        try {
            const ch: any = await this.channelService.getDefaultChannel();
            const cfg = await this.getConfig(Number(ch?.id) || 1);
            storeName = cfg.businessName || null;
        } catch { storeName = null; }
        const status = hooks?.licence() ?? null;
        return {
            stats: this.toDigestStats(current, previous),
            tips,
            tier: hooks?.tier() ?? 'free',
            licence: describeLicence(status),
            evalState: hooks?.evalState() ?? null,
            adminUrl,
            premiumFeatures: PREMIUM_FEATURES,
            storeName,
            settingsHint: 'Change the recipient or stop this weekly report in Admin → Quotations → Settings → Weekly report.',
        };
    }

    private async sendDigest(to: string, mail: DigestMail): Promise<void> {
        const smtp = this.smtpSettings();
        if (smtp) {
            await this.sendWithDeadline(this.transporter(smtp), { from: smtp.from, to, subject: mail.subject, text: mail.text, html: mail.html });
            return;
        }
        const env = smtpTransportFromEnv();
        if (!env) throw new Error('SMTP is not configured (SMTP_SERVER / SMTP_USER env or plugin options)');
        await env.sendMail({ to, subject: mail.subject, text: mail.text, html: mail.html });
    }

    /** Merchant address, in order: a channel's notify / reply-to address,
     *  the licence customer, the evaluation reminder lead. */
    private async digestDefaultRecipient(): Promise<string | null> {
        const configs = await this.db.query(`SELECT notifyEmail, replyTo FROM quotation_config ORDER BY channelId`).catch(() => []);
        for (const field of ['notifyEmail', 'replyTo']) {
            for (const c of configs) {
                const v = String(c?.[field] || '').trim();
                if (v) return v.split(',')[0].trim();
            }
        }
        const customer = describeLicence(this.digestHooks?.licence() ?? null)?.customer;
        if (customer) return customer;
        return this.prefs.get('eval.leadEmail');
    }

    /** This week's report rendered without sending it (admin "Preview"). */
    async digestPreview(): Promise<DigestMail> {
        const end = new Date();
        const start = new Date(end.getTime() - 7 * DAY_MS);
        const partial = await this.collectDigest(start, end);
        return composeDigest({ ...partial, pluginName: PLUGIN_NAME, shortId: PLUGIN_ID, periodStart: start, periodEnd: end });
    }
}
