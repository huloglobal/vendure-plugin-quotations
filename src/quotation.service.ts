// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable, OnModuleInit } from '@nestjs/common';
import {
    ChannelService,
    ConfigService,
    Customer,
    CustomerService,
    EventBus,
    Logger,
    Order,
    OrderService,
    Permission,
    ProductVariant,
    ProductVariantTranslation,
    RequestContext,
    RequestContextService,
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
import { formatMoney, isInclusive, lineTotal, quoteTotals, requestVatRate } from './pricing';
import { quoteVersion } from './quote-version';
import { clampOfferDays, clampOfferPercent, offerPercentText, preOfferQuote } from './expiry-offer';
import { orderLinesMatchQuote, quoteSurchargeFor } from './quote-total';
import { renderQuotePage } from './templates';
import { customerQuoteMail, requestAckMail, staffMail, CustomerKind } from './emails';
import { EmailField } from './email-layout';
import { eventQuote, PUBLISHED_EVENT_TYPES, QuotationEvent, QuotationEventType } from './events';
import { renderQuotePdf } from './pdf';
import {
    carryPartNumbers, checkVariantCustomField, cleanPartNumber, compilePattern, customerLineCode, customFieldColumn, isSafeColumn,
    partDisplay, PartNumberDisplay, PartNumbersOptions, pickTranslated, publishablePartNumber, ResolvedPartNumbers, staffLineCodes,
} from './part-numbers';
import {
    cleanPoNumber, cleanVatNumber, describeReferenceChange, orderReferenceFields, orNull, referenceRows, referencesNote,
} from './references';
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

/**
 * What the free tier does not have — shown on the admin banners and in the
 * weekly report. Free: building, sending (and test-sending, marking as sent),
 * the customer page with accept/decline, the PDF, storefront requests,
 * "My quotes", the chaser and expiry reminder, auto-expiry, HULO Payments pay
 * links on acceptance, EventBus events, KPIs and the 12-month report.
 */
export const PREMIUM_FEATURES = [
    'Convert accepted quotes to draft orders from the admin',
    'Quote templates',
    'Follow-up sequences',
    'Discount approval',
    'Webhooks with Slack and Teams alerts',
    'Sales reports by staff and source, with CSV export',
    'Deposits and balance payments',
    'Last-chance price before expiry',
    'Weekly report and set-up checklist',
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

/** 'send' (to the customer), 'mark_sent' (shared by the store) or 'test' (to staff). */
export type SendMode = 'send' | 'mark_sent' | 'test';
/** A check that may hold a send: return a message to refuse it, or null to let it go. */
export type PreSendGate = (q: any, mode: SendMode, actor: string) => Promise<string | null>;
/** Told about every trail entry (after it is stored). */
export type TrailListener = (e: { id: number; quoteId: number; type: string; detail: string; actor: string }) => void;

/**
 * The weekly report scheduler, held back while premium is off (the report is
 * a premium feature): ticks do nothing then, and the clock is not moved, so
 * the report resumes on the next due Monday once a licence is active.
 */
class PremiumDigest extends WeeklyDigest {
    constructor(opts: ConstructorParameters<typeof WeeklyDigest>[0], private premium: () => boolean) { super(opts); }
    async tick(now: Date = new Date()): Promise<boolean> {
        if (!this.premium()) return false;
        return super.tick(now);
    }
}

/** statuses a customer can still respond from */
const OPEN_STATUSES: QuoteStatus[] = ['sent', 'viewed'];
/** statuses an admin can still edit */
const EDITABLE_STATUSES: QuoteStatus[] = ['requested', 'draft', 'sent', 'viewed'];
/** public quote-request throttle: per client address, sliding hour */
const REQUESTS_PER_HOUR = 10;
/** request acknowledgements: at most one per recipient per day, and this many per hour per process */
const ACKS_PER_HOUR = 30;
/** quote requests per e-mail address per hour, counted in the database (so across processes and restarts) */
const REQUESTS_PER_EMAIL_PER_HOUR = 10;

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
            this.weeklyDigest = new PremiumDigest({
                pluginId: PLUGIN_ID, pluginName: PLUGIN_NAME, prefs: this.prefs,
                collect: (from, to) => this.collectDigest(from, to),
                send: (to, mail) => this.sendDigest(to, mail),
                defaultRecipient: () => this.digestDefaultRecipient(),
            }, () => this.isPremium());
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
        private eventBus?: EventBus,
        private requestContextService?: RequestContextService,
        private customerService?: CustomerService,
        private configService?: ConfigService,
    ) {}

    private get db() { return adapterFor(this.connection.rawConnection); }
    /** The SQL adapter (MariaDB/MySQL/Postgres) the companion services share. */
    get sql() { return this.db; }

    setOptions(o: QuotationsPluginOptions) { this.options = o || {}; }
    getOptions() { return this.options; }

    // ── Premium + extension hooks (supplied by the plugin class and the companion services) ──
    private premiumCheck: () => boolean = () => false;
    setPremiumCheck(fn: () => boolean) { this.premiumCheck = fn; }
    /** Licensed, or inside the evaluation. */
    isPremium(): boolean { try { return !!this.premiumCheck(); } catch { return false; } }

    private preSendGates: PreSendGate[] = [];
    addPreSendGate(gate: PreSendGate) { this.preSendGates.push(gate); }
    /** The first refusal from a gate, or null. Test sends go through the gates too (they decide whether to hold them). */
    async preSend(q: any, mode: SendMode, actor: string): Promise<string | null> {
        for (const g of this.preSendGates) {
            const r = await g(q, mode, actor).catch((e: any) => `Could not check the quote before sending: ${e?.message || e}`);
            if (r) return r;
        }
        return null;
    }

    private trailListeners: TrailListener[] = [];
    onTrail(fn: TrailListener) { this.trailListeners.push(fn); }

    /** A request context on the quote's channel for work no admin started (the customer page, the cron, payment events). */
    async systemCtx(channelId: number): Promise<RequestContext> {
        const channel: any = await this.channelService.findOne(RequestContext.empty(), channelId).catch(() => undefined)
            || await this.channelService.getDefaultChannel().catch(() => undefined);
        if (this.requestContextService && channel) {
            return this.requestContextService.create({ apiType: 'admin', channelOrToken: channel });
        }
        return RequestContext.empty();
    }

    async onModuleInit() {
        await this.ensureSchema();
        // Checks the partNumbers option against the host's custom fields now, so a problem is in the start-up log.
        this.partNumberConfig();
        await this.repairDoubleVatRequests();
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
        // 0.9.0: validity counted from the send, payment (pay link + paid), My quotes and payment lookups.
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS validityDays INT NULL`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS paidAt DATETIME NULL`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS payUrl VARCHAR(1000) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS payRef VARCHAR(190) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS payProvider VARCHAR(120) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation ADD INDEX IF NOT EXISTS idx_q_order (convertedOrderId)`).catch(() => undefined);
        await this.db.query(`ALTER TABLE quotation ADD INDEX IF NOT EXISTS idx_q_customer (customerId)`).catch(() => undefined);
        await this.db.query(`ALTER TABLE quotation ADD INDEX IF NOT EXISTS idx_q_requested (customerEmail, requestedAt)`).catch(() => undefined);
        // 0.10.1: line prices that include VAT (a Vendure channel with prices including tax), and the
        // requester's address on storefront requests. Existing quotes keep 0: they were priced ex-VAT.
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS pricesIncludeTax TINYINT NOT NULL DEFAULT 0`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS requestIp VARCHAR(64) NOT NULL DEFAULT ''`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS payLinkOnAccept TINYINT NOT NULL DEFAULT 0`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS attachPdf TINYINT NOT NULL DEFAULT 0`);
        // 0.12.0: the customer's own references, both optional (NULL = none): their purchase-order number and VAT number.
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS poNumber VARCHAR(64) NULL`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS customerVatNumber VARCHAR(32) NULL`);
        // 0.14.0: the last-chance price before expiry (premium). Per channel: off by default, 5% off, 3 days before.
        // Per quote: when it was considered (the claim, kept for good once applied or skipped), the percentage
        // applied (NULL with expiryOfferAt set = considered and skipped), and the figures it replaced.
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS expiryOfferEnabled TINYINT NOT NULL DEFAULT 0`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS expiryOfferPercent DECIMAL(5,2) NOT NULL DEFAULT 5`);
        await this.db.query(`ALTER TABLE quotation_config ADD COLUMN IF NOT EXISTS expiryOfferDays INT NOT NULL DEFAULT 3`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS expiryOfferAt DATETIME NULL`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS expiryOfferPercent DECIMAL(5,2) NULL`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS preOfferTotalPence INT NULL`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS preOfferDiscountType VARCHAR(8) NULL`);
        await this.db.query(`ALTER TABLE quotation ADD COLUMN IF NOT EXISTS preOfferDiscountValue DECIMAL(12,2) NULL`);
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
        // 0.13.0: the manufacturer part number customers see instead of the SKU (NULL = none).
        await this.db.query(`ALTER TABLE quotation_line ADD COLUMN IF NOT EXISTS partNumber VARCHAR(64) NULL`);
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
            expiryOfferEnabled: !!Number(row.expiryOfferEnabled ?? 0),
            expiryOfferPercent: clampOfferPercent(row.expiryOfferPercent, DEFAULT_CONFIG.expiryOfferPercent),
            expiryOfferDays: clampOfferDays(row.expiryOfferDays, DEFAULT_CONFIG.expiryOfferDays),
            emailSubject: row.emailSubject || DEFAULT_CONFIG.emailSubject,
            emailBody: row.emailBody || DEFAULT_CONFIG.emailBody,
            notifyOnView: !!Number(row.notifyOnView ?? 0),
            websiteUrl: row.websiteUrl ?? '',
            phone: row.phone ?? '',
            addressText: row.addressText ?? '',
            footerNote: row.footerNote ?? '',
            acceptRequests: !!Number(row.acceptRequests ?? 1),
            requestAckBody: row.requestAckBody || DEFAULT_CONFIG.requestAckBody,
            payLinkOnAccept: !!Number(row.payLinkOnAccept ?? 0),
            attachPdf: !!Number(row.attachPdf ?? 0),
        };
    }

    async getConfig(channelId: number): Promise<QuoteChannelConfig> {
        const rows = await this.db.query(`SELECT * FROM quotation_config WHERE channelId = ?`, [channelId]);
        return rows.length ? this.rowToConfig(rows[0]) : { ...DEFAULT_CONFIG, channelId };
    }

    async getAllConfigs(): Promise<QuoteChannelConfig[]> {
        const channels = await this.db.query(`SELECT id AS channelId, code AS channelCode, \`pricesIncludeTax\` AS pricesIncludeTax FROM channel ORDER BY id`);
        const rows = await this.db.query(`SELECT * FROM quotation_config`).catch(() => []);
        return channels.map((ch: any) => {
            const existing = rows.find((r: any) => r.channelId === ch.channelId);
            const cfg = existing ? this.rowToConfig(existing, ch.channelCode)
                : { ...DEFAULT_CONFIG, channelId: ch.channelId, channelCode: ch.channelCode };
            // Read-only: new quotes on this channel price catalogue lines inc. VAT when it is set.
            return { ...cfg, channelPricesIncludeTax: isInclusive(ch) };
        });
    }

    async saveConfig(c: QuoteChannelConfig): Promise<void> {
        await this.db.query(
            `INSERT INTO quotation_config (channelId, numberPrefix, nextNumber, defaultValidityDays, defaultVatRate, defaultTerms,
                businessName, replyTo, notifyEmail, currency, logoUrl, accentColor, chaserEnabled, chaserAfterDays,
                expiryReminderDays, emailSubject, emailBody, notifyOnView, websiteUrl, phone, addressText, footerNote,
                acceptRequests, requestAckBody, payLinkOnAccept, attachPdf, expiryOfferEnabled, expiryOfferPercent, expiryOfferDays)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE numberPrefix=VALUES(numberPrefix), defaultValidityDays=VALUES(defaultValidityDays),
                defaultVatRate=VALUES(defaultVatRate), defaultTerms=VALUES(defaultTerms), businessName=VALUES(businessName),
                replyTo=VALUES(replyTo), notifyEmail=VALUES(notifyEmail), currency=VALUES(currency), logoUrl=VALUES(logoUrl),
                accentColor=VALUES(accentColor), chaserEnabled=VALUES(chaserEnabled), chaserAfterDays=VALUES(chaserAfterDays),
                expiryReminderDays=VALUES(expiryReminderDays), emailSubject=VALUES(emailSubject), emailBody=VALUES(emailBody),
                notifyOnView=VALUES(notifyOnView), websiteUrl=VALUES(websiteUrl), phone=VALUES(phone),
                addressText=VALUES(addressText), footerNote=VALUES(footerNote),
                acceptRequests=VALUES(acceptRequests), requestAckBody=VALUES(requestAckBody),
                payLinkOnAccept=VALUES(payLinkOnAccept), attachPdf=VALUES(attachPdf),
                expiryOfferEnabled=VALUES(expiryOfferEnabled), expiryOfferPercent=VALUES(expiryOfferPercent),
                expiryOfferDays=VALUES(expiryOfferDays)`,
            // numberPrefix is VARCHAR(12): a longer one failed the save (strict mode) or was cut silently.
            [c.channelId, String(c.numberPrefix || 'Q-').replace(/[\r\n]/g, '').slice(0, 12) || 'Q-', Math.max(1, Number(c.nextNumber) || 1),
             Math.max(1, Number(c.defaultValidityDays) || 30), Number(c.defaultVatRate) || 0, String(c.defaultTerms || '').slice(0, 4000),
             c.businessName || '', c.replyTo || '', c.notifyEmail || '', (c.currency || 'GBP').toUpperCase().slice(0, 3),
             c.logoUrl || '', c.accentColor || '#1d4ed8', c.chaserEnabled ? 1 : 0, Math.max(1, Number(c.chaserAfterDays) || 3),
             Math.max(0, Number(c.expiryReminderDays) || 0), String(c.emailSubject || '').slice(0, 300), String(c.emailBody || '').slice(0, 4000), c.notifyOnView ? 1 : 0,
             String(c.websiteUrl || '').slice(0, 300), String(c.phone || '').slice(0, 64),
             String(c.addressText || '').slice(0, 500), String(c.footerNote || '').slice(0, 500),
             c.acceptRequests === false ? 0 : 1, String(c.requestAckBody || '').slice(0, 4000),
             c.payLinkOnAccept ? 1 : 0, c.attachPdf ? 1 : 0,
             // Percent 0.5–50 and days 1–30: out-of-range values are brought inside, blanks take the defaults.
             c.expiryOfferEnabled ? 1 : 0, clampOfferPercent(c.expiryOfferPercent), clampOfferDays(c.expiryOfferDays)],
            { conflictColumns: ['channelId'] },
        );
    }

    /** Whether the channel's catalogue prices include tax (Vendure's Channel.pricesIncludeTax). */
    async channelTax(channelId: number): Promise<{ pricesIncludeTax: boolean }> {
        const [row] = await this.db.query(`SELECT \`pricesIncludeTax\` AS pricesIncludeTax FROM channel WHERE id = ?`, [channelId]).catch(() => []);
        return { pricesIncludeTax: isInclusive(row) };
    }

    /**
     * Before 0.10.1 a storefront request on a "prices include tax" channel was
     * priced from the VAT-inclusive catalogue price and VAT was added again.
     * Requests nobody has touched yet (status `requested`, never edited, never
     * sent) are re-priced here, once, with the VAT split out of the price; the
     * trail records the old and new totals. Anything sent or edited is left
     * alone (see the README for the read-only check). Returns the references fixed.
     */
    async repairDoubleVatRequests(): Promise<string[]> {
        const rows = await this.db.query(
            `SELECT q.id FROM quotation q JOIN channel ch ON ch.id = q.channelId
             WHERE q.status = 'requested' AND q.pricesIncludeTax = 0 AND ch.\`pricesIncludeTax\` IS TRUE
               AND q.createdBy LIKE 'customer:%' AND q.sentAt IS NULL
               AND NOT EXISTS (SELECT 1 FROM quotation_event e WHERE e.quoteId = q.id AND e.type IN ('updated', 'sent', 'repriced'))`,
            []).catch((e: any) => { Logger.warn(`double-VAT request check failed: ${e?.message}`, loggerCtx); return []; });
        const fixed: string[] = [];
        for (const r of rows) {
            const q = await this.getQuote(Number(r.id));
            if (!q) continue;
            const lines = (q.lines || []).map((l: any) => ({ ...l, quantity: Number(l.quantity), unitPricePence: Number(l.unitPricePence), lineDiscountPercent: Number(l.lineDiscountPercent) }));
            const t = quoteTotals(lines, q.discountType || 'none', Number(q.discountValue || 0), Number(q.vatRate), true);
            const res = await this.db.query(
                `UPDATE quotation SET pricesIncludeTax = 1, subTotalPence = ?, discountPence = ?, vatPence = ?, totalPence = ?, updatedAt = NOW()
                 WHERE id = ? AND status = 'requested' AND pricesIncludeTax = 0`,
                [t.subTotalPence, t.discountPence, t.vatPence, t.totalPence, q.id], { needAffected: true });
            if (Number(res?.affectedRows || 0) !== 1) continue;
            await this.logEvent(Number(q.id), 'repriced',
                `Re-priced: the catalogue prices already include VAT, which had been added again (total ${formatMoney(Number(q.totalPence), q.currency)} → ${formatMoney(t.totalPence, q.currency)} inc. VAT ${formatMoney(t.vatPence, q.currency)})`, 'system');
            fixed.push(String(q.reference));
        }
        if (fixed.length) Logger.info(`Re-priced ${fixed.length} untouched storefront request(s) that had VAT added twice: ${fixed.join(', ')}`, loggerCtx);
        return fixed;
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

    // ── Part numbers (0.13.0) ───────────────────────────────────────────
    private partCfg: { opts: unknown; resolved: ResolvedPartNumbers } | null = null;

    /**
     * The `partNumbers` option, checked once per options object against the
     * host's Vendure config: the custom field must be a single, unencrypted
     * text field on ProductVariant and the pattern must compile. Otherwise
     * part numbers are not taken from the catalogue (one warning in the log);
     * the label, `hideSku` and part numbers typed by staff still apply.
     */
    partNumberConfig(): ResolvedPartNumbers {
        const opts = this.options.partNumbers;
        if (this.partCfg && this.partCfg.opts === opts) return this.partCfg.resolved;
        const resolved = this.resolvePartNumbers(opts);
        this.partCfg = { opts, resolved };
        if (resolved.configured && !resolved.fromCatalogue) {
            Logger.warn(`partNumbers: ${resolved.reason}. Part numbers will not be taken from the catalogue; ` +
                `part numbers typed on quote lines${resolved.display.hideSku ? ' and hideSku' : ''} still apply.`, loggerCtx);
        }
        return resolved;
    }

    private resolvePartNumbers(opts: PartNumbersOptions | undefined): ResolvedPartNumbers {
        const display = partDisplay(opts);
        const off = (reason: string): ResolvedPartNumbers => ({
            configured: !!opts, fromCatalogue: false, customField: String(opts?.customField || ''), column: '', localized: false, pattern: null, display, reason,
        });
        if (!opts) return off('not configured');
        const field = checkVariantCustomField(this.configService?.customFields, opts.customField);
        if (!field.ok) return off(field.reason || 'the custom field cannot be used');
        const pattern = compilePattern(opts.pattern);
        if (pattern.error) return off(pattern.error);
        const column = this.customFieldColumnName(String(opts.customField), field.localized);
        if (!isSafeColumn(column)) return off(`the database column of "${opts.customField}" could not be resolved`);
        return { configured: true, fromCatalogue: true, customField: String(opts.customField), column, localized: field.localized, pattern: pattern.re, display };
    }

    /** The custom field's column, from TypeORM's metadata (any naming strategy), else Vendure's default naming. */
    private customFieldColumnName(name: string, localized: boolean): string {
        try {
            const meta = this.connection.rawConnection.getMetadata(localized ? ProductVariantTranslation : ProductVariant);
            const col = meta.findColumnWithPropertyPath(`customFields.${name}`);
            if (col?.databaseName) return col.databaseName;
        } catch { /* not initialised (tests): the default naming below */ }
        return customFieldColumn(name);
    }

    /** How line codes are shown to customers (label, hideSku). */
    partNumberDisplay(): PartNumberDisplay { return this.partNumberConfig().display; }

    /** For the admin page: whether part numbers are on, where they come from, and how they show. */
    partNumberSettings(): { configured: boolean; fromCatalogue: boolean; customField: string; label: string; hideSku: boolean; problem: string | null } {
        const p = this.partNumberConfig();
        return {
            configured: p.configured, fromCatalogue: p.fromCatalogue, customField: p.customField, label: p.display.label, hideSku: p.display.hideSku,
            problem: p.configured && !p.fromCatalogue ? p.reason || null : null,
        };
    }

    /** The channel's default language (localized part number fields prefer it). */
    private async channelLanguage(channelId?: number | null): Promise<string> {
        if (!channelId) return 'en';
        const [row] = await this.db.query(`SELECT \`defaultLanguageCode\` AS languageCode FROM channel WHERE id = ?`, [channelId]).catch(() => []);
        return String(row?.languageCode || 'en');
    }

    /**
     * Each variant's part number that may be shown to customers (the custom
     * field's value, cleaned, matching the pattern), by variant id. Empty when
     * part numbers are not taken from the catalogue. Never throws.
     */
    async catalogueParts(variantIds: unknown[], channelId?: number | null): Promise<Map<number, string>> {
        const out = new Map<number, string>();
        const p = this.partNumberConfig();
        const ids = [...new Set(variantIds.map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 500);
        if (!p.fromCatalogue || !ids.length) return out;
        const partCol = p.column;
        try {
            if (!p.localized) {
                const rows = await this.db.query(
                    `SELECT pv.id AS productVariantId, pv.\`${partCol}\` AS partNumber FROM product_variant pv WHERE pv.id IN (${ids.map(() => '?').join(',')})`, ids);
                for (const r of rows) {
                    const v = publishablePartNumber(r.partNumber, p.pattern);
                    if (v) out.set(Number(r.productVariantId), v);
                }
            } else {
                const rows = await this.db.query(
                    `SELECT t.\`baseId\` AS productVariantId, t.\`languageCode\` AS languageCode, t.\`${partCol}\` AS partNumber
                     FROM product_variant_translation t WHERE t.\`baseId\` IN (${ids.map(() => '?').join(',')})`, ids);
                const prefer = [await this.channelLanguage(channelId), 'en'];
                const byId = new Map<number, any[]>();
                for (const r of rows) byId.set(Number(r.productVariantId), [...(byId.get(Number(r.productVariantId)) || []), r]);
                for (const [id, list] of byId) {
                    const v = pickTranslated(list, prefer, p.pattern);
                    if (v) out.set(id, v);
                }
            }
        } catch (e: any) {
            Logger.warn(`part number lookup failed: ${e?.message}`, loggerCtx);
        }
        return out;
    }

    /**
     * The part numbers of a quote's lines as they are stored: a line sent
     * without one keeps the one stored at its position (an edit from a page
     * or API client that does not know the field); a catalogue line with none
     * takes the variant's from the catalogue; one typed by staff is kept as
     * typed and never replaced.
     */
    private async withPartNumbers(lines: QuoteLineInput[], channelId: number, previous?: any[] | null): Promise<QuoteLineInput[]> {
        const carried = carryPartNumbers(lines, previous);
        const missing = carried.filter(l => l.productVariantId && !cleanPartNumber(l.partNumber)).map(l => Number(l.productVariantId));
        const fromCatalogue = missing.length ? await this.catalogueParts(missing, channelId) : new Map<number, string>();
        return carried.map(l => ({
            ...l,
            partNumber: cleanPartNumber(l.partNumber) || (l.productVariantId ? fromCatalogue.get(Number(l.productVariantId)) || '' : ''),
        }));
    }

    // ── CRUD ────────────────────────────────────────────────────────────
    private sanitizeLines(lines: QuoteLineInput[]): QuoteLineInput[] {
        return (lines || [])
            .filter(l => l && (l.description || l.productVariantId))
            .slice(0, 200)
            .map(l => ({
                productVariantId: l.productVariantId ? Number(l.productVariantId) : null,
                sku: String(l.sku || '').slice(0, 64),
                // Left out (undefined): an edit keeps the line's stored part number (see withPartNumbers).
                ...(l.partNumber === undefined ? {} : { partNumber: cleanPartNumber(l.partNumber) }),
                description: String(l.description || '').slice(0, 500),
                quantity: Math.max(1, Math.min(100000, Math.floor(Number(l.quantity) || 1))),
                unitPricePence: Math.max(0, Math.floor(Number(l.unitPricePence) || 0)),
                lineDiscountPercent: Math.min(100, Math.max(0, Number(l.lineDiscountPercent) || 0)),
            }));
    }

    async createQuote(channelId: number, input: QuoteInput, actor: string): Promise<any> {
        const cfg = await this.getConfig(channelId);
        const lines = await this.withPartNumbers(this.sanitizeLines(input.lines), channelId);
        if (!lines.length) throw new Error('A quote needs at least one line');
        const vatRate = input.vatRate ?? cfg.defaultVatRate;
        const discountType = input.discountType || 'none';
        const discountValue = Number(input.discountValue || 0);
        // Catalogue prices on a "prices include tax" channel already carry VAT: a new quote follows the channel.
        const pricesIncludeTax = typeof input.pricesIncludeTax === 'boolean'
            ? input.pricesIncludeTax : (await this.channelTax(channelId)).pricesIncludeTax;
        const totals = quoteTotals(lines, discountType, discountValue, vatRate, pricesIncludeTax);
        const reference = await this.nextReference(channelId);
        const token = crypto.randomBytes(24).toString('hex');
        // The validity period; it starts afresh when the quote is first sent (see sendQuote / markSent).
        const validityDays = Math.min(365, Math.max(1, Math.floor(Number(input.validityDays) || cfg.defaultValidityDays || 30)));
        const res = await this.db.query(
            `INSERT INTO quotation (channelId, reference, status, token, customerId, customerName, customerEmail,
                customerCompany, customerPhone, notes, internalNotes, terms, vatRate, discountType, discountValue,
                currency, validUntil, subTotalPence, discountPence, vatPence, totalPence, createdBy,
                preparedByName, preparedByEmail, validityDays, pricesIncludeTax, poNumber, customerVatNumber, createdAt, updatedAt)
             VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
            [channelId, reference, token, input.customerId || null,
             String(input.customerName || '').slice(0, 190), String(input.customerEmail || '').toLowerCase().slice(0, 190),
             String(input.customerCompany || '').slice(0, 190), String(input.customerPhone || '').slice(0, 64),
             String(input.notes || '').slice(0, 20_000), String(input.internalNotes || '').slice(0, 20_000), String(input.terms ?? cfg.defaultTerms ?? '').slice(0, 20_000),
             vatRate, discountType, discountValue, (input.currency || cfg.currency || 'GBP').toUpperCase().slice(0, 3),
             validityDays, totals.subTotalPence, totals.discountPence, totals.vatPence, totals.totalPence,
             actor.slice(0, 190),
             String((input as any).preparedByName || '').slice(0, 190), String((input as any).preparedByEmail || '').toLowerCase().slice(0, 190),
             validityDays, pricesIncludeTax ? 1 : 0,
             orNull(cleanPoNumber(input.poNumber)), orNull(cleanVatNumber(input.customerVatNumber))],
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
        const placeholders = lines.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(',');
        const params = lines.flatMap((l, pos) => [quoteId, pos, l.productVariantId || null, l.sku || '', orNull(cleanPartNumber(l.partNumber)),
            l.description, l.quantity, l.unitPricePence, l.lineDiscountPercent || 0, lineTotal(l)]);
        await this.db.query(
            `INSERT INTO quotation_line (quoteId, position, productVariantId, sku, partNumber, description, quantity, unitPricePence, lineDiscountPercent, totalPence)
             VALUES ${placeholders}`, params);
    }

    async updateQuote(quoteId: number, input: QuoteInput, actor: string): Promise<any> {
        const existing = await this.getQuote(quoteId);
        if (!existing) throw new Error('Quote not found');
        if (!EDITABLE_STATUSES.includes(existing.status)) {
            throw new Error(`A ${existing.status} quote can no longer be edited — create a revision instead`);
        }
        const lines = await this.withPartNumbers(this.sanitizeLines(input.lines), Number(existing.channelId), existing.lines);
        if (!lines.length) throw new Error('A quote needs at least one line');
        const vatRate = input.vatRate ?? existing.vatRate;
        const discountType = input.discountType || 'none';
        const discountValue = Number(input.discountValue || 0);
        const pricesIncludeTax = typeof input.pricesIncludeTax === 'boolean' ? input.pricesIncludeTax : isInclusive(existing);
        const totals = quoteTotals(lines, discountType, discountValue, vatRate, pricesIncludeTax);
        // A last-chance price stays as staff now set it, but its earlier total ("was £X") no longer describes this
        // version, so it is cleared (preOfferTotalPence = NULL below); expiryOfferAt is kept, so the offer never
        // comes round again.
        // Validity only moves when the editor actually sets it; a typo fix must not push expiry out.
        const newValidity = Number(input.validityDays);
        const touchValidity = Number.isFinite(newValidity) && newValidity > 0;
        // The references change only when the caller sends them: an older admin page (or API client) that
        // does not know the fields must not wipe a PO number recorded since.
        const setPo = input.poNumber !== undefined;
        const setVat = input.customerVatNumber !== undefined;
        const refs = {
            poNumber: setPo ? cleanPoNumber(input.poNumber) : String(existing.poNumber || ''),
            customerVatNumber: setVat ? cleanVatNumber(input.customerVatNumber) : String(existing.customerVatNumber || ''),
        };
        await this.db.query(
            `UPDATE quotation SET customerId=?, customerName=?, customerEmail=?, customerCompany=?, customerPhone=?,
                notes=?, internalNotes=?, terms=?, vatRate=?, discountType=?, discountValue=?, currency=?,
                validUntil=${touchValidity ? 'DATE_ADD(NOW(), INTERVAL ? DAY)' : 'validUntil'},
                validityDays=${touchValidity ? '?' : 'validityDays'},
                subTotalPence=?, discountPence=?, vatPence=?, totalPence=?, pricesIncludeTax=?,
                preparedByName=?, preparedByEmail=?,
                poNumber=${setPo ? '?' : 'poNumber'}, customerVatNumber=${setVat ? '?' : 'customerVatNumber'},
                preOfferTotalPence=NULL, updatedAt=NOW()
             WHERE id = ?`,
            [input.customerId || null, String(input.customerName || '').slice(0, 190),
             String(input.customerEmail || '').toLowerCase().slice(0, 190), String(input.customerCompany || '').slice(0, 190),
             String(input.customerPhone || '').slice(0, 64), String(input.notes || '').slice(0, 20_000), String(input.internalNotes || '').slice(0, 20_000),
             String(input.terms ?? existing.terms ?? '').slice(0, 20_000), vatRate, discountType, discountValue,
             (input.currency || existing.currency).toUpperCase().slice(0, 3),
             ...(touchValidity ? [Math.min(365, Math.max(1, Math.floor(newValidity))), Math.min(365, Math.max(1, Math.floor(newValidity)))] : []),
             totals.subTotalPence, totals.discountPence, totals.vatPence, totals.totalPence, pricesIncludeTax ? 1 : 0,
             String((input as any).preparedByName || '').slice(0, 190), String((input as any).preparedByEmail || '').toLowerCase().slice(0, 190),
             ...(setPo ? [orNull(refs.poNumber)] : []), ...(setVat ? [orNull(refs.customerVatNumber)] : []),
             quoteId]);
        await this.replaceLines(quoteId, lines);
        const changed = describeReferenceChange(existing, refs);
        await this.logEvent(quoteId, 'updated', changed ? `Quote updated (${changed})` : 'Quote updated', actor);
        return this.getQuote(quoteId);
    }

    /**
     * Record or change the customer's PO and VAT numbers, in any state: they
     * are the customer's own references, not part of what they accept (an
     * accepted quote often gets its PO afterwards). A field left out is kept;
     * '' or null removes it. A converted quote's draft order keeps the copy it
     * was given at conversion.
     */
    async setReferences(quoteId: number, input: { poNumber?: unknown; customerVatNumber?: unknown }, actor: string): Promise<any> {
        const q = await this.getQuote(quoteId);
        if (!q) throw new Error('Quote not found');
        const next = {
            poNumber: input.poNumber === undefined ? String(q.poNumber || '') : cleanPoNumber(input.poNumber),
            customerVatNumber: input.customerVatNumber === undefined ? String(q.customerVatNumber || '') : cleanVatNumber(input.customerVatNumber),
        };
        const changed = describeReferenceChange(q, next);
        if (!changed) return q;
        await this.db.query(`UPDATE quotation SET poNumber = ?, customerVatNumber = ?, updatedAt = NOW() WHERE id = ?`,
            [orNull(next.poNumber), orNull(next.customerVatNumber), quoteId]);
        await this.logEvent(quoteId, 'updated', `Customer references: ${changed}`, actor);
        return this.getQuote(quoteId);
    }

    async deleteQuote(quoteId: number): Promise<void> {
        const q = await this.getQuote(quoteId);
        if (!q) return;
        if (q.status !== 'draft' && q.status !== 'requested') throw new Error('Only draft quotes and requests can be deleted — cancel instead');
        await this.publishEvent({ ...q, status: 'deleted' }, 'deleted', `Quote ${q.reference} deleted`);
        await this.db.query(`DELETE FROM quotation_line WHERE quoteId = ?`, [quoteId]);
        await this.db.query(`DELETE FROM quotation_event WHERE quoteId = ?`, [quoteId]);
        for (const t of ['quotation_followup', 'quotation_approval', 'quotation_deposit']) {
            await this.db.query(`DELETE FROM ${t} WHERE quoteId = ?`, [quoteId]).catch(() => undefined);
        }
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
            // The VAT number belongs to the customer; a PO number to this deal, so only a revision keeps it.
            customerVatNumber: q.customerVatNumber, poNumber: asRevision ? q.poNumber : null,
            notes: q.notes, internalNotes: q.internalNotes, terms: q.terms,
            vatRate: q.vatRate, pricesIncludeTax: isInclusive(q), discountType: q.discountType, discountValue: q.discountValue,
            currency: q.currency, validityDays: this.validityDaysOf(q),
            lines: q.lines.map((l: any) => ({
                // A part number the source line has (from the catalogue or typed) goes with it; an empty one is
                // taken from the catalogue as it is now.
                productVariantId: l.productVariantId, sku: l.sku, partNumber: l.partNumber || '', description: l.description,
                quantity: l.quantity, unitPricePence: l.unitPricePence, lineDiscountPercent: l.lineDiscountPercent,
            })),
        }, actor);
        // A last-chance price the source was given stays in the discount copied above, and the copy never gets a
        // second one on top: it carries the source's offer date and percentage (not the source's earlier total).
        if (q.expiryOfferAt && q.expiryOfferPercent != null) {
            await this.db.query(`UPDATE quotation SET expiryOfferAt = ?, expiryOfferPercent = ? WHERE id = ?`,
                [q.expiryOfferAt, Number(q.expiryOfferPercent), created.id]);
        }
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
        q.pricesIncludeTax = isInclusive(q);
        q.lines = await this.db.query(`SELECT * FROM quotation_line WHERE quoteId = ? ORDER BY position`, [quoteId]);
        q.events = await this.db.query(`SELECT type, detail, actor, createdAt FROM quotation_event WHERE quoteId = ? ORDER BY createdAt DESC, id DESC LIMIT 50`, [quoteId]);
        return q;
    }

    async getQuoteByToken(token: string): Promise<any | null> {
        if (!/^[a-f0-9]{48}$/.test(token)) return null;
        const [q] = await this.db.query(`SELECT * FROM quotation WHERE token = ? LIMIT 1`, [token]).catch(() => []);
        if (!q) return null;
        q.pricesIncludeTax = isInclusive(q);
        q.lines = await this.db.query(`SELECT * FROM quotation_line WHERE quoteId = ? ORDER BY position`, [q.id]);
        return q;
    }

    async listQuotes(channelId: number | null, opts: { status?: string; search?: string; page?: number; perPage?: number }): Promise<any> {
        const where: string[] = [];
        const params: any[] = [];
        if (channelId) { where.push('channelId = ?'); params.push(channelId); }
        if (opts.status && opts.status !== 'all') { where.push('status = ?'); params.push(opts.status); }
        if (opts.search) {
            where.push('(reference LIKE ? OR customerName LIKE ? OR customerEmail LIKE ? OR customerCompany LIKE ? OR poNumber LIKE ?)');
            const like = `%${opts.search.slice(0, 100)}%`;
            params.push(like, like, like, like, like);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const perPage = Math.min(100, Math.max(5, Number(opts.perPage) || 25));
        const page = Math.max(1, Number(opts.page) || 1);
        const [count] = await this.db.query(`SELECT COUNT(*) AS n FROM quotation ${whereSql}`, params);
        const items = await this.db.query(
            `SELECT id, channelId, reference, status, customerName, customerEmail, customerCompany, poNumber, totalPence, currency,
                    validUntil, sentAt, viewedAt, respondedAt, convertedOrderId, createdAt, updatedAt
             FROM quotation ${whereSql} ORDER BY id DESC LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`, params);
        return { items, totalItems: Number(count?.n || 0), page, perPage };
    }

    /**
     * Add an entry to the quote's activity trail, then tell the listeners
     * (webhooks, pay links) and publish a {@link QuotationEvent} on the
     * EventBus for the types subscribers care about.
     */
    async logEvent(quoteId: number, type: string, detail: string, actor = ''): Promise<void> {
        const res = await this.db.query(
            `INSERT INTO quotation_event (quoteId, type, detail, actor, createdAt) VALUES (?, ?, ?, ?, NOW())`,
            [quoteId, type.slice(0, 24), detail.slice(0, 1000), actor.slice(0, 190)], { needInsertId: true }).catch(() => null);
        const id = Number(res?.insertId || 0);
        for (const fn of this.trailListeners) {
            try { fn({ id, quoteId, type, detail, actor }); } catch (e: any) { Logger.warn(`trail listener failed: ${e?.message}`, loggerCtx); }
        }
        if (PUBLISHED_EVENT_TYPES.has(type)) void this.publishEvent(quoteId, type as QuotationEventType, detail, actor);
    }

    /** Publish a QuotationEvent (never throws; subscribers run after this request's work). */
    async publishEvent(quoteIdOrQuote: number | any, type: QuotationEventType, detail: string, actor = ''): Promise<void> {
        if (!this.eventBus) return;
        try {
            const q = typeof quoteIdOrQuote === 'object' ? quoteIdOrQuote
                : (await this.db.query(`SELECT * FROM quotation WHERE id = ?`, [quoteIdOrQuote]))[0];
            if (!q) return;
            // The event carries the lines (with their SKU and part number).
            if (!Array.isArray(q.lines)) q.lines = await this.db.query(`SELECT * FROM quotation_line WHERE quoteId = ? ORDER BY position`, [q.id]).catch(() => []);
            const ctx = await this.systemCtx(Number(q.channelId) || 1);
            await this.eventBus.publish(new QuotationEvent(ctx, type, eventQuote(q), detail, actor));
        } catch (e: any) {
            Logger.warn(`could not publish the ${type} quotation event: ${e?.message}`, loggerCtx);
        }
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

    /**
     * The quote's validity period in days: as set in the editor, else derived
     * from the stored dates (quotes made before 0.9.0), else the channel default.
     */
    validityDaysOf(q: any, cfg?: QuoteChannelConfig): number {
        let d = Number(q.validityDays || 0);
        if (d < 1 && q.validUntil && q.createdAt) d = Math.round((new Date(q.validUntil).getTime() - new Date(q.createdAt).getTime()) / DAY_MS);
        if (d < 1) d = Number(cfg?.defaultValidityDays || DEFAULT_CONFIG.defaultValidityDays);
        return Math.max(1, Math.min(365, Math.floor(d)));
    }

    /**
     * E-mail the quote to the customer and open it for their response. A
     * first send (draft or request) starts the validity period, so the e-mail
     * (and its PDF) carry the new date; a resend keeps the date, and a quote
     * whose date has passed must be extended first. Free.
     */
    async sendQuote(quoteId: number, actor: string): Promise<{ ok: boolean; reason?: string }> {
        const q = await this.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        if (!q.customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q.customerEmail)) return { ok: false, reason: 'The quote has no valid customer email' };
        if (['accepted', 'declined', 'converted', 'cancelled', 'expired'].includes(q.status)) {
            return { ok: false, reason: `A ${q.status} quote cannot be sent` };
        }
        const held = await this.preSend(q, 'send', actor);
        if (held) return { ok: false, reason: held };
        const cfg = await this.getConfig(q.channelId);
        const first = q.status === 'draft' || q.status === 'requested';
        const days = this.validityDaysOf(q, cfg);
        if (first) {
            q.validUntil = new Date(Date.now() + days * DAY_MS);
        } else if (q.validUntil && new Date(q.validUntil).getTime() <= Date.now()) {
            return { ok: false, reason: `This quote's validity ended on ${new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}. Extend it first, then send it again.` };
        }
        const res = await this.deliverEmail(q, cfg, 'quote');
        if (!res.ok) return res;
        if (first) {
            await this.db.query(
                `UPDATE quotation SET status='sent', sentAt=NOW(), validUntil=DATE_ADD(NOW(), INTERVAL ? DAY), validityDays=?, expiryReminderSentAt=NULL, updatedAt=NOW()
                 WHERE id = ? AND status IN ('draft','requested')`, [days, days, quoteId]);
        } else {
            await this.db.query(`UPDATE quotation SET sentAt=NOW(), updatedAt=NOW() WHERE id = ? AND status IN ('sent','viewed')`, [quoteId]);
        }
        const until = new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        await this.logEvent(quoteId, 'sent', first ? `Sent to ${q.customerEmail}; valid until ${until}` : `Sent again to ${q.customerEmail}`, actor);
        return { ok: true };
    }

    /**
     * The store shared the quote itself (the PDF, or the customer link by its
     * own e-mail): open it for the customer's response without e-mailing.
     * Only a draft or a request moves, and its validity starts now. Free.
     */
    async markSent(quoteId: number, actor: string): Promise<{ ok: boolean; reason?: string }> {
        const q = await this.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        const held = await this.preSend(q, 'mark_sent', actor);
        if (held) return { ok: false, reason: held };
        const cfg = await this.getConfig(q.channelId);
        const days = this.validityDaysOf(q, cfg);
        const res = await this.db.query(
            `UPDATE quotation SET status='sent', sentAt=NOW(), validUntil=DATE_ADD(NOW(), INTERVAL ? DAY), validityDays=?, expiryReminderSentAt=NULL, updatedAt=NOW()
             WHERE id = ? AND status IN ('draft','requested')`, [days, days, quoteId], { needAffected: true });
        if (Number(res?.affectedRows || 0) !== 1) {
            const now = await this.getQuote(quoteId);
            if (now && OPEN_STATUSES.includes(now.status)) return { ok: false, reason: 'This quote is already marked as sent: the customer can open the link.' };
            if (now?.status === 'expired') return { ok: false, reason: 'This quote has expired. Extend it to open it for the customer again.' };
            return { ok: false, reason: `A ${now?.status || 'missing'} quote cannot be marked as sent.` };
        }
        const until = new Date(Date.now() + days * DAY_MS).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        await this.logEvent(quoteId, 'sent', `Marked as sent (shared by the store); valid until ${until}`, actor);
        return { ok: true };
    }

    /** The {{placeholders}} every customer e-mail can use. */
    emailVars(q: any, cfg: QuoteChannelConfig, extra: Record<string, string> = {}): Record<string, string> {
        return {
            reference: q.reference,
            customerName: q.customerName || 'there',
            businessName: cfg.businessName || 'our team',
            staffName: q.preparedByName || cfg.businessName || 'our team',
            total: formatMoney(q.totalPence, q.currency),
            validUntil: q.validUntil ? new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
            quoteUrl: this.quoteUrl(q.token),
            poNumber: String(q.poNumber || ''),
            vatNumber: String(q.customerVatNumber || ''),
            ...extra,
        };
    }

    private async deliverEmail(q: any, cfg: QuoteChannelConfig, kind: 'quote' | 'chaser' | 'expiry' | 'expiry-offer', overrideTo?: string,
        offer?: { percent: number; wasPence: number }): Promise<{ ok: boolean; reason?: string }> {
        let subject = cfg.emailSubject || DEFAULT_CONFIG.emailSubject;
        let body = cfg.emailBody || DEFAULT_CONFIG.emailBody;
        let vars: Record<string, string> | undefined;
        if (kind === 'chaser') {
            subject = `Reminder: quotation {{reference}} from {{businessName}}`;
            body = 'Hi {{customerName}},\n\nJust a gentle reminder: your quotation {{reference}} for {{total}} is waiting for you:\n\n{{quoteUrl}}\n\nIt stays valid until {{validUntil}}. If you have any questions, simply reply to this e-mail.\n\nKind regards,\n{{businessName}}';
        } else if (kind === 'expiry') {
            subject = `Your quotation {{reference}} expires soon`;
            body = 'Hi {{customerName}},\n\nA quick reminder: quotation {{reference}} for {{total}} expires on {{validUntil}}.\n\nYou can accept it online here:\n\n{{quoteUrl}}\n\nIf the timing does not work for you, reply and we will extend it.\n\nKind regards,\n{{businessName}}';
        } else if (kind === 'expiry-offer') {
            // The last-chance price (premium): `q` already carries the reduced total; `offer` says what it replaced.
            subject = 'Your quotation {{reference}}: {{offerPercent}} off if you accept by {{validUntil}}';
            body = 'Hi {{customerName}},\n\nYour quotation {{reference}} expires on {{validUntil}}. If you accept it by then, the price is {{total}} instead of {{wasTotal}}.\n\n{{quoteUrl}}\n\nIf you have any questions, simply reply to this e-mail.\n\nKind regards,\n{{businessName}}';
            vars = { offerPercent: offerPercentText(offer?.percent), wasTotal: formatMoney(Number(offer?.wasPence || 0), q.currency) };
        }
        return this.emailCustomer(q, cfg, subject, body, { to: overrideTo, test: !!overrideTo, attachPdf: cfg.attachPdf, kind, vars, offer });
    }

    /** Whether quote e-mails can go at all (SMTP from the options or the SMTP_* environment). */
    mailConfigured(): boolean { return !!this.smtpSettings(); }

    /**
     * The last-chance price e-mail (premium; sent once by the hourly job): `q` carries the reduced price,
     * `offer` the percentage and the total it replaces. The shared design, with the PDF when the channel
     * attaches it.
     */
    async sendExpiryOfferEmail(q: any, cfg: QuoteChannelConfig, offer: { percent: number; wasPence: number }): Promise<{ ok: boolean; reason?: string }> {
        return this.deliverEmail(q, cfg, 'expiry-offer', undefined, offer);
    }

    /**
     * One e-mail to the customer (or `to`, for a test), as the member of staff
     * who prepared the quote: their name fronts the From header and replies go
     * straight to them. Templates use {{placeholders}} (see emailVars). The
     * template text sits in the shared e-mail design (emails.ts) with the
     * quote's summary and button; a plain-text part goes with it.
     */
    async emailCustomer(q: any, cfg: QuoteChannelConfig, subjectTpl: string, bodyTpl: string,
        opts: { to?: string; test?: boolean; attachPdf?: boolean; button?: { url: string; label: string }; vars?: Record<string, string>; kind?: CustomerKind; amountDue?: string;
            offer?: { percent: number; wasPence: number } } = {}): Promise<{ ok: boolean; reason?: string }> {
        const smtp = this.smtpSettings();
        if (!smtp) return { ok: false, reason: 'SMTP is not configured (SMTP_SERVER / SMTP_USER env or plugin options)' };
        const url = this.quoteUrl(q.token);
        const vars = this.emailVars(q, cfg, opts.vars);
        const render = (t: string) => String(t || '').replace(/\{\{(\w+)\}\}/g, (_m, k) => vars[k] ?? '');
        try {
            const transporter = this.transporter(smtp);
            const senderName = q.preparedByName
                ? (cfg.businessName ? `${q.preparedByName} — ${cfg.businessName}` : q.preparedByName)
                : (cfg.businessName || '');
            const mail = customerQuoteMail({
                q, cfg, kind: opts.kind || (opts.button ? 'custom' : 'quote'), body: render(bodyTpl), quoteUrl: url,
                test: opts.test, button: opts.button, amountDue: opts.amountDue, offer: opts.offer,
            });
            await this.sendWithDeadline(transporter, {
                from: senderName ? `"${senderName.replace(/["\r\n]/g, "'")}" <${smtp.from}>` : smtp.from,
                to: opts.to || q.customerEmail,
                replyTo: q.preparedByEmail || cfg.replyTo || undefined,
                subject: ((opts.test ? '[TEST] ' : '') + render(subjectTpl)).replace(/[\r\n]+/g, ' '),
                text: mail.text,
                html: mail.html,
                attachments: opts.attachPdf
                    ? [{ filename: `Quotation-${String(q.reference).replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`, content: renderQuotePdf(q, cfg, url, { codes: this.partNumberDisplay() }), contentType: 'application/pdf' }]
                    : undefined,
            });
            return { ok: true };
        } catch (e: any) {
            return { ok: false, reason: e.message };
        }
    }

    /** A note to members of staff (approvals), in the compact e-mail design. Never throws. */
    async mailStaff(to: string[], subject: string, mail: { html: string; text: string } | string): Promise<boolean> {
        const smtp = this.smtpSettings();
        const list = [...new Set(to.map(t => String(t || '').trim().toLowerCase()).filter(t => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)))].slice(0, 50);
        if (!smtp || !list.length) return false;
        const body = typeof mail === 'string' ? { text: mail } : mail;
        try {
            await this.sendWithDeadline(this.transporter(smtp), { from: smtp.from, to: list.join(', '), subject: subject.replace(/[\r\n]+/g, ' '), ...body });
            return true;
        } catch (e: any) {
            Logger.warn(`staff e-mail failed: ${e?.message}`, loggerCtx);
            return false;
        }
    }

    /** The admin link to one quote, when the admin URL is known. */
    quoteAdminUrl(quoteId: number): string {
        const base = this.adminUrl();
        return base ? `${base}?quote=${quoteId}` : '';
    }

    /** Fire-and-forget notification to the merchant (request, first view, accept/decline). */
    private async notifyMerchant(q: any, cfg: QuoteChannelConfig, subject: string, mail: { html: string; text: string }): Promise<void> {
        const smtp = this.smtpSettings();
        // The preparing member of staff always hears about it; the channel
        // notify address is copied in when it differs.
        const targets = [...new Set([q.preparedByEmail, cfg.notifyEmail || cfg.replyTo].filter(Boolean))];
        const to = targets.join(', ');
        if (!smtp || !to) return;
        try {
            await this.sendWithDeadline(this.transporter(smtp), { from: smtp.from, to, subject: subject.replace(/[\r\n]+/g, ' '), text: mail.text, html: mail.html });
        } catch (e: any) {
            Logger.warn(`merchant notification failed: ${e.message}`, loggerCtx);
        }
    }

    /** The rows every store notification about a quote shows. */
    private quoteRows(q: any, extra: EmailField[] = []): EmailField[] {
        return [
            { label: 'Quotation', value: String(q.reference || ''), mono: true },
            { label: 'Customer', value: [q.customerName, q.customerEmail ? `<${q.customerEmail}>` : ''].filter(Boolean).join(' ') },
            { label: 'Company', value: String(q.customerCompany || '') },
            ...referenceRows(q, 'store'),
            { label: 'Total', value: formatMoney(q.totalPence, q.currency) },
            ...extra,
        ];
    }

    private adminButton(q: any, label = 'Open the quote') {
        const url = this.quoteAdminUrl(Number(q.id));
        return url ? { url, label } : undefined;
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
                    void this.notifyMerchant(q, cfg, `Quote ${q.reference} was just opened`, staffMail(cfg, {
                        heading: `Quote ${q.reference} was just opened`,
                        intro: `${q.customerName || q.customerEmail} opened the quote for the first time. This is a good moment to follow up.`,
                        rows: this.quoteRows(q),
                        button: this.adminButton(q),
                    }));
                }
            }
        }
        return q;
    }

    /**
     * `version` is the fingerprint the quote page embedded (see quote-version.ts); an acceptance must carry the current one.
     * `refs` are the optional PO and VAT numbers from the accept form: saved with an acceptance (an empty
     * field keeps what the quote already has), ignored on a decline. They are the customer's own references,
     * so they are not part of the fingerprint.
     */
    async respond(token: string, action: 'accept' | 'decline', name: string, comment: string, version = '',
        refs: { poNumber?: unknown; vatNumber?: unknown } = {}): Promise<{ ok: boolean; reason?: string; quote?: any }> {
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
            return { ok: false, reason: this.changedSinceOpened(q, String(version || '')) };
        }
        const status = action === 'accept' ? 'accepted' : 'declined';
        const po = action === 'accept' ? cleanPoNumber(refs.poNumber) : '';
        const vat = action === 'accept' ? cleanVatNumber(refs.vatNumber) : '';
        // The total is re-checked in the same statement so an edit landing between the read and this write cannot be accepted unseen.
        const done = await this.db.query(
            `UPDATE quotation SET status=?, respondedAt=NOW(), acceptedBy=?, responseComment=?,
                poNumber=COALESCE(?, poNumber), customerVatNumber=COALESCE(?, customerVatNumber), updatedAt=NOW()
             WHERE id = ? AND status IN ('sent','viewed') AND totalPence = ?`,
            [status, action === 'accept' ? cleanName : '', cleanComment, orNull(po), orNull(vat), q.id, Number(q.totalPence)], { needAffected: true });
        if (Number(done?.affectedRows || 0) !== 1) {
            const now = await this.getQuote(q.id);
            // Still open: its price moved between the read above and this write (a staff edit, or the last-chance
            // price landing just then). The page shows the current version for the customer to look at again.
            if (now && OPEN_STATUSES.includes(now.status)) {
                return { ok: false, reason: action === 'accept' ? this.changedSinceOpened(now, String(version || ''))
                    : 'This quotation changed just now — please look at the current version below.' };
            }
            return { ok: false, reason: `This quote is ${now?.status || 'no longer open'} and can no longer be responded to` };
        }
        const answered = { ...q, poNumber: po || q.poNumber || '', customerVatNumber: vat || q.customerVatNumber || '' };
        const given = describeReferenceChange(q, answered);
        await this.logEvent(q.id, status, action === 'accept'
            ? `Accepted by "${cleanName}"${cleanComment ? ` — ${cleanComment}` : ''}${given ? ` (${given})` : ''}`
            : `Declined${cleanComment ? ` — ${cleanComment}` : ''}`, q.customerEmail);
        const cfg = await this.getConfig(q.channelId);
        void this.notifyMerchant(q, cfg, `Quote ${q.reference} ${status} — ${formatMoney(q.totalPence, q.currency)}`, staffMail(cfg, {
            heading: `Quote ${q.reference} ${status}`,
            intro: `${q.customerName || q.customerEmail} ${status} quote ${q.reference}.`,
            rows: this.quoteRows(answered, action === 'accept' ? [{ label: 'Signed by', value: cleanName }] : []),
            note: cleanComment ? { title: 'Their comment', text: cleanComment } : undefined,
            outro: action === 'accept' ? 'Open the quote in Admin → Quotations to convert it to an order.' : 'Open the quote in Admin → Quotations to follow up.',
            button: this.adminButton(q),
        }));
        return { ok: true, quote: await this.getQuote(q.id) };
    }

    /**
     * Why an acceptance from a page opened earlier is refused. When the only change since is the last-chance
     * price (the page showed exactly the quote before it), the customer is told the price came down and what
     * it is now; they accept again from the page, which shows the current version. Otherwise the general reason.
     * Either way nothing is accepted at a price other than the stored one.
     */
    private changedSinceOpened(q: any, version: string): string {
        const before = preOfferQuote(q);
        if (before && version && version === quoteVersion(before)) {
            const until = q.validUntil ? new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
            return `The price of this quotation has come down since you opened it: it is now ${formatMoney(Number(q.totalPence), q.currency)} `
                + `instead of ${formatMoney(Number(q.preOfferTotalPence), q.currency)}${until ? ` if you accept by ${until}` : ''}. Please check it below and accept again.`;
        }
        return 'This quotation has changed since you opened it — please review the current version below and accept again.';
    }

    // ── Conversion to a Vendure draft order ─────────────────────────────
    /**
     * Creates a draft Order from an accepted quote. Catalogue-linked lines
     * are added as real order lines; the difference between catalogue and
     * quoted pricing (plus any free-text lines) lands as a single
     * "Quotation …" surcharge, so the draft order total equals the quote
     * total exactly. The admin completes the draft as usual.
     */
    async convertToDraftOrder(ctx: RequestContext, quoteId: number, actor: string, opts: { system?: boolean } = {}): Promise<{ ok: boolean; reason?: string; orderId?: number; orderCode?: string }> {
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
        // The pay link on acceptance converts on the customer's click: no administrator, no permission to check.
        if (!opts.system && !octx.userHasPermissions([Permission.CreateOrder])) {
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
            await this.attachCustomer(octx, Number(draft.id), q);
            await this.carryReferences(octx, Number(draft.id), q);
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
     * Put the quote's customer on the draft order: the linked account, else an
     * existing customer with the quote's e-mail address (never renamed), else
     * a new guest customer. Best effort: a failure leaves the draft without a
     * customer, as before, for the admin to set.
     */
    private async attachCustomer(ctx: RequestContext, orderId: number, q: any): Promise<void> {
        try {
            const repo = this.connection.getRepository(ctx, Customer);
            let customer: any = null;
            if (q.customerId) customer = await repo.findOne({ where: { id: q.customerId } as any });
            const email = String(q.customerEmail || '').trim().toLowerCase();
            if (!customer && email) customer = await repo.findOne({ where: { emailAddress: email } as any });
            if (!customer && email && this.customerService) {
                const parts = String(q.customerName || '').trim().split(/\s+/);
                const created: any = await this.customerService.createOrUpdate(ctx, {
                    emailAddress: email, firstName: parts[0] || '', lastName: parts.slice(1).join(' ') || '',
                    phoneNumber: q.customerPhone || undefined,
                } as any, false);
                if (created && !created.errorCode) customer = created;
            }
            if (customer?.id && !customer.deletedAt) await this.orderService.addCustomerToOrder(ctx, orderId, customer);
        } catch (e: any) {
            Logger.warn(`could not put the customer of quote ${q.reference} on its draft order: ${e?.message}`, loggerCtx);
        }
    }

    /**
     * Carry the customer's PO and VAT numbers onto the draft order, where the
     * host has a place for them: the Order custom field `poNumber` and the
     * billing address's `vat` (an Address custom field), each only when the
     * host's Vendure config defines it (checked at runtime, never assumed). A
     * private order note records both either way. Best effort: a failure
     * leaves them on the quote and never fails the conversion.
     */
    private async carryReferences(ctx: RequestContext, orderId: number, q: any): Promise<void> {
        const po = cleanPoNumber(q.poNumber);
        const vat = cleanVatNumber(q.customerVatNumber);
        if (!po && !vat) return;
        const fields = orderReferenceFields(this.configService?.customFields);
        try {
            if (po && fields.poNumber) await this.orderService.updateCustomFields(ctx, orderId, { poNumber: po });
            if (vat && fields.vat) {
                // Vendure's setBillingAddress needs a whole address (country included); a draft has none yet,
                // so the VAT number goes onto the stored billing address as it is, keeping anything already there.
                const repo = this.connection.getRepository(ctx, Order);
                const order: any = await repo.findOne({ where: { id: orderId } as any });
                const billing: any = order?.billingAddress && typeof order.billingAddress === 'object' ? order.billingAddress : {};
                await repo.update(orderId as any, { billingAddress: { ...billing, customFields: { ...(billing.customFields || {}), vat } } } as any);
            }
        } catch (e: any) {
            Logger.warn(`could not put the PO / VAT number of quote ${q.reference} on its draft order: ${e?.message}`, loggerCtx);
        }
        try {
            await this.orderService.addNoteToOrder(ctx, { id: orderId, note: referencesNote({ ...q, poNumber: po, customerVatNumber: vat }, fields), isPublic: false });
        } catch (e: any) {
            Logger.warn(`could not note the PO / VAT number of quote ${q.reference} on its draft order: ${e?.message}`, loggerCtx);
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
        // Vendure derives each line's net from its gross price, so on a VAT-inclusive quote the order's
        // net can differ from the quote's by rounding (a penny per line) while the total is exact.
        const netSlack = isInclusive(q) ? (q.lines || []).length : 0;
        if (Number(order.subTotalWithTax) === wantGross && Math.abs(Number(order.subTotal) - wantNet) <= netSlack) return 'unchanged';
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
    private async priceRequestedLines(channelId: number, lines: QuoteRequestLineInput[], lang = 'en'): Promise<Array<QuoteLineInput & { taxRate?: number | null }>> {
        const ids = [...new Set(lines.map(l => Number(l.productVariantId)).filter(n => Number.isInteger(n) && n > 0))];
        const skus = [...new Set(lines.map(l => String(l.sku || '').trim().slice(0, 64)).filter(Boolean))];
        let rows: any[] = [];
        if (ids.length || skus.length) {
            const conds: string[] = []; const params: any[] = [lang, channelId];
            if (ids.length) { conds.push(`pv.id IN (${ids.map(() => '?').join(',')})`); params.push(...ids); }
            if (skus.length) { conds.push(`pv.sku IN (${skus.map(() => '?').join(',')})`); params.push(...skus); }
            rows = await this.db.query(
                // The variant's tax rate is the one for its tax category in the channel's default tax zone,
                // as Vendure prices it (customer-group-specific rates are left out: a request has no group).
                `SELECT pv.id AS productVariantId, pv.sku, COALESCE(pvt.name, pvt_en.name) AS name, pvp.price AS pricePence, tr.value AS taxRate
                 FROM product_variant pv
                 LEFT JOIN product_variant_translation pvt ON pvt.\`baseId\` = pv.id AND pvt.\`languageCode\` = ?
                 LEFT JOIN product_variant_translation pvt_en ON pvt_en.\`baseId\` = pv.id AND pvt_en.\`languageCode\` = 'en'
                 JOIN product_variant_price pvp ON pvp.\`variantId\` = pv.id AND pvp.\`channelId\` = ?
                 LEFT JOIN channel ch ON ch.id = pvp.\`channelId\`
                 LEFT JOIN tax_rate tr ON tr.\`categoryId\` = pv.\`taxCategoryId\` AND tr.\`zoneId\` = ch.\`defaultTaxZoneId\`
                      AND tr.enabled IS TRUE AND tr.\`customerGroupId\` IS NULL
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
                ? { productVariantId: Number(hit.productVariantId), sku: String(hit.sku || ''), description: String(hit.name || hit.sku || 'Catalogue item').slice(0, 500), quantity, unitPricePence: Math.max(0, Math.floor(Number(hit.pricePence) || 0)), taxRate: hit.taxRate == null ? null : Number(hit.taxRate) }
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
    /** Requests from this address in the last hour, from the database (shared by every process, kept across restarts). */
    private async recentRequestsFor(email: string): Promise<number> {
        const [row] = await this.db.query(
            `SELECT COUNT(*) AS n FROM quotation WHERE customerEmail = ? AND requestedAt IS NOT NULL AND requestedAt > DATE_SUB(NOW(), INTERVAL 1 HOUR)`,
            [email]).catch(() => [{ n: 0 }]);
        return Number(row?.n || 0);
    }

    /**
     * `customerId` is the signed-in storefront customer, when the request
     * carried a shop session: the request is then linked to that account (and
     * shows under "My quotes"). Guest requests are never linked by e-mail.
     */
    async createRequest(channelId: number, input: QuoteRequestInput, clientKey: string, customerId: number | null = null, clientIp: string | null = null): Promise<{ ok: boolean; reference?: string; reason?: string }> {
        const cfg = await this.getConfig(channelId);
        if (!cfg.acceptRequests) return { ok: false, reason: 'Quote requests are not accepted on this channel' };
        if (input.website) return { ok: true, reference: '' };
        const email = String(input.email || '').trim().toLowerCase().slice(0, 190);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, reason: 'Please enter a valid email address' };
        if (!this.requestAllowed(clientKey || email) || !this.requestAllowed(`email:${email}`)) return { ok: false, reason: 'Too many requests — please try again later' };
        if (await this.recentRequestsFor(email) >= REQUESTS_PER_EMAIL_PER_HOUR) return { ok: false, reason: 'Too many requests — please try again later' };
        const message = String(input.message || '').trim().slice(0, 2000);
        const source = String(input.source || 'storefront').trim().slice(0, 64);
        const rawLines = Array.isArray(input.lines) ? input.lines.slice(0, 50) : [];
        let lines = await this.priceRequestedLines(channelId, rawLines.filter(l => l && (l.productVariantId || l.sku || l.description)));
        if (!lines.length) {
            if (!message) return { ok: false, reason: 'Tell us what you need a quote for' };
            lines = [{ productVariantId: null, sku: '', description: `Customer enquiry — see request: ${message.slice(0, 120)}`, quantity: 1, unitPricePence: 0 }];
        }
        // Priced the way the channel prices them: catalogue prices include VAT when the channel says so,
        // and the VAT rate is the catalogue lines' own rate rather than the quote default.
        const tax = await this.channelTax(channelId);
        const rated = requestVatRate(lines, cfg.defaultVatRate);
        const q = await this.createQuote(channelId, {
            pricesIncludeTax: tax.pricesIncludeTax,
            vatRate: rated.rate,
            customerId: customerId || null,
            customerName: String(input.name || '').trim().slice(0, 190) || email,
            customerEmail: email,
            customerCompany: String(input.company || '').trim().slice(0, 190),
            customerPhone: String(input.phone || '').trim().slice(0, 64),
            poNumber: cleanPoNumber(input.poNumber),
            customerVatNumber: cleanVatNumber(input.vatNumber),
            lines,
        }, `customer:${email}`);
        await this.db.query(
            `UPDATE quotation SET status='requested', requestMessage=?, requestSource=?, requestIp=?, requestedAt=NOW(), updatedAt=NOW() WHERE id = ?`,
            [message, source, String(clientIp || '').slice(0, 64), q.id]);
        await this.logEvent(q.id, 'requested', `Requested by the customer via ${source}${message ? ` — "${message.slice(0, 200)}"` : ''}`, email);
        if (rated.mixed) {
            await this.logEvent(q.id, 'comment', `The requested items carry different VAT rates (${rated.rates.join('%, ')}%); the quote uses ${rated.rate}% for all of them — check the VAT before sending`, 'system');
        }
        // The stored lines: catalogue lines carry their part numbers by now. Staff see the SKU and the part number.
        const stored: any[] = q.lines?.length ? q.lines : lines;
        const display = this.partNumberDisplay();
        const summary = stored.map(l => {
            const codes = staffLineCodes(l, display);
            return `${l.quantity} × ${l.description}${codes ? ` (${codes})` : ''}${Number(l.unitPricePence) ? ` @ ${formatMoney(Number(l.unitPricePence), q.currency)}` : ''}`;
        }).join('\n');
        const indicative = lines.some(l => l.unitPricePence > 0) ? ` — indicative ${formatMoney(q.totalPence, q.currency)} at list` : '';
        void this.notifyMerchant(q, cfg, `New quote request ${q.reference} from ${q.customerCompany || q.customerName}`, staffMail(cfg, {
            heading: `New quote request ${q.reference}`,
            intro: `${q.customerName || email} asked for a quote via ${source}${indicative}.`,
            rows: [
                { label: 'Reference', value: String(q.reference || ''), mono: true },
                { label: 'Name', value: String(q.customerName || '') },
                { label: 'E-mail', value: email },
                { label: 'Company', value: String(q.customerCompany || '') },
                { label: 'Phone', value: String(q.customerPhone || '') },
                ...referenceRows(q, 'store'),
            ],
            list: { title: 'Requested', items: summary ? summary.split('\n') : [] },
            note: message ? { title: 'Message', text: message } : undefined,
            outro: `Open Quotations → ${q.reference}, price it and click Send.`,
            button: this.adminButton(q, 'Price the request'),
        }));
        // The endpoint is public, so the acknowledgement must not relay anything the requester typed (name,
        // free-text lines, message) to an address they chose: it lists catalogue lines by their catalogue name only.
        // A catalogue line shows its part number (from the catalogue, never typed by the requester); never the SKU.
        const catalogueLines = stored.filter(l => l.productVariantId && Number(l.unitPricePence) > 0);
        const others = stored.length - catalogueLines.length;
        const ackSummary = [
            ...catalogueLines.map(l => `${l.quantity} × ${l.description}${String(l.partNumber || '').trim() ? ` (${customerLineCode({ partNumber: l.partNumber }, display)})` : ''}`),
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
        const mail = requestAckMail(q, cfg, String(cfg.requestAckBody).replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k) => vars[k] ?? ''));
        try {
            const transporter = this.transporter(smtp);
            await this.sendWithDeadline(transporter, {
                from: cfg.businessName ? `"${cfg.businessName.replace(/"/g, '')}" <${smtp.from}>` : smtp.from,
                to,
                replyTo: cfg.replyTo || cfg.notifyEmail || undefined,
                subject: `We've received your quote request (${q.reference})`,
                text: mail.text,
                html: mail.html,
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

    /** Catalogue search for the editor; each row carries the variant's part number ('' when none, or when part numbers are off). */
    async searchVariants(channelId: number, term: string, lang = 'en'): Promise<any[]> {
        const rows = await this.searchVariantRows(channelId, term, lang);
        const parts = await this.catalogueParts(rows.map(r => r.productVariantId), channelId);
        return rows.map(r => ({ ...r, partNumber: parts.get(Number(r.productVariantId)) || '' }));
    }

    private async searchVariantRows(channelId: number, term: string, lang = 'en'): Promise<any[]> {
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
    async searchCustomers(term: string, channelId: number | null = null): Promise<any[]> {
        const like = `%${String(term || '').slice(0, 80)}%`;
        const inChannel = channelId ? ' AND id IN (SELECT `customerId` FROM customer_channels_channel WHERE `channelId` = ?)' : '';
        return this.db.query(
            `SELECT id AS customerId, \`firstName\` AS firstName, \`lastName\` AS lastName, \`emailAddress\` AS emailAddress, \`phoneNumber\` AS phoneNumber,
                    (SELECT company FROM address WHERE \`customerId\` = customer.id AND company <> '' LIMIT 1) AS company
             FROM customer
             WHERE \`deletedAt\` IS NULL AND (\`firstName\` LIKE ? OR \`lastName\` LIKE ? OR \`emailAddress\` LIKE ?)${inChannel}
             ORDER BY \`lastName\` ASC LIMIT 20`,
            channelId ? [like, like, like, channelId] : [like, like, like]).catch(() => []);
    }

    /** Send the real quote email to a staff address instead of the customer. The quote does not change. Free. */
    async testSend(quoteId: number, to: string): Promise<{ ok: boolean; reason?: string }> {
        const q = await this.getQuote(quoteId);
        if (!q) return { ok: false, reason: 'Quote not found' };
        const held = await this.preSend(q, 'test', to);
        if (held) return { ok: false, reason: held };
        const cfg = await this.getConfig(q.channelId);
        return this.deliverEmail(q, cfg, 'quote', to);
    }

    /**
     * The customer quote page exactly as the customer would see it, for staff:
     * it does not count as an opening and its accept form is switched off.
     */
    async staffPreviewHtml(quoteId: number): Promise<string | null> {
        const q = await this.getQuote(quoteId);
        if (!q) return null;
        const cfg = await this.getConfig(q.channelId);
        if (q.status === 'draft' || q.status === 'requested') {
            // Not sent yet: show the dates the customer will get when it goes out now.
            q.validUntil = new Date(Date.now() + this.validityDaysOf(q, cfg) * DAY_MS);
            q.status = 'sent';
        }
        return renderQuotePage(q, cfg, { preview: true, extra: await this.pageExtras(q), codes: this.partNumberDisplay() });
    }

    /** Payment / deposit text and buttons for the customer page (filled in by the payment service). */
    pageExtrasProvider: ((q: any) => Promise<{ payUrl?: string; payLabel?: string; paid?: boolean; depositText?: string }>) | null = null;
    async pageExtras(q: any): Promise<{ payUrl?: string; payLabel?: string; paid?: boolean; depositText?: string; pdfUrl?: string }> {
        const base = this.pageExtrasProvider ? await this.pageExtrasProvider(q).catch(() => ({})) : {};
        return { ...base, pdfUrl: q.token ? `${this.quoteUrl(q.token)}/pdf` : undefined };
    }

    /**
     * The quote as a PDF (free). The "accept online" line is printed while the
     * customer can still respond. Drafts render with the dates they would get
     * if sent now.
     */
    async quotePdf(quoteId: number | null, token?: string): Promise<{ filename: string; pdf: Buffer } | null> {
        const q = quoteId ? await this.getQuote(quoteId) : token ? await this.getQuoteByToken(token) : null;
        if (!q) return null;
        const cfg = await this.getConfig(q.channelId);
        if (q.status === 'draft' || q.status === 'requested') q.validUntil = new Date(Date.now() + this.validityDaysOf(q, cfg) * DAY_MS);
        const extras = this.pageExtrasProvider ? await this.pageExtrasProvider(q).catch(() => ({} as any)) : {} as any;
        const acceptUrl = OPEN_STATUSES.includes(q.status) ? this.quoteUrl(q.token) : null;
        return {
            filename: `Quotation-${String(q.reference).replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`,
            pdf: renderQuotePdf(q, cfg, acceptUrl, { depositText: extras?.depositText, codes: this.partNumberDisplay() }),
        };
    }

    // ── "My quotes" for signed-in customers ─────────────────────────────
    /** The customer id behind a storefront session's user, or null. */
    async customerIdForUser(userId: number | string | null | undefined): Promise<number | null> {
        if (!userId) return null;
        const [row] = await this.db.query(`SELECT id FROM customer WHERE \`userId\` = ? AND \`deletedAt\` IS NULL LIMIT 1`, [Number(userId)]).catch(() => []);
        return row?.id ? Number(row.id) : null;
    }

    /**
     * Quotes linked to one customer account (customerId), never matched by
     * e-mail: each row carries the quote's secret link. Drafts are the store's
     * work in progress and never shown; requests show as "awaiting price".
     */
    async quotesForCustomer(customerId: number, channelId?: number | null): Promise<any[]> {
        if (!customerId) return [];
        const params: any[] = [customerId];
        let chan = '';
        if (channelId) { chan = ' AND channelId = ?'; params.push(channelId); }
        const rows = await this.db.query(
            `SELECT id, channelId, reference, status, token, currency, totalPence, validUntil, sentAt, createdAt, respondedAt, paidAt, payUrl, convertedOrderId, poNumber
             FROM quotation WHERE customerId = ?${chan} AND status <> 'draft' ORDER BY id DESC LIMIT 100`, params);
        // The lines of the quotes the customer can open, with the code a customer may see (never the SKU under hideSku).
        const display = this.partNumberDisplay();
        const openIds = rows.filter((r: any) => r.status !== 'requested').map((r: any) => Number(r.id));
        const lineRows = openIds.length ? await this.db.query(
            `SELECT quoteId, description, quantity, sku, partNumber FROM quotation_line WHERE quoteId IN (${openIds.map(() => '?').join(',')}) ORDER BY quoteId, position`,
            openIds).catch(() => []) : [];
        const linesOf = new Map<number, any[]>();
        for (const l of lineRows) {
            const list = linesOf.get(Number(l.quoteId)) || [];
            list.push({
                description: String(l.description || ''), quantity: Number(l.quantity),
                partNumber: String(l.partNumber || ''), code: customerLineCode(l, display),
            });
            linesOf.set(Number(l.quoteId), list);
        }
        const out: any[] = [];
        for (const r of rows) {
            const extras = this.pageExtrasProvider ? await this.pageExtrasProvider(r).catch(() => ({} as any)) : {} as any;
            const visible = r.status !== 'requested';
            out.push({
                id: Number(r.id), reference: r.reference, status: r.status,
                statusLabel: r.paidAt || extras?.paid ? 'Paid' : r.status === 'requested' ? 'Awaiting price' : r.status,
                date: r.sentAt || r.createdAt,
                validUntil: r.status === 'requested' ? null : r.validUntil,
                totalPence: r.status === 'requested' ? null : Number(r.totalPence), currency: r.currency,
                url: visible ? this.quoteUrl(r.token) : null,
                pdfUrl: visible ? `${this.quoteUrl(r.token)}/pdf` : null,
                payUrl: !r.paidAt && extras?.payUrl ? extras.payUrl : null,
                paid: !!(r.paidAt || extras?.paid),
                canRespond: OPEN_STATUSES.includes(r.status),
                /** the customer's own PO number ('' when none) */
                poNumber: String(r.poNumber || ''),
                /** what is quoted (not for requests still awaiting a price): description, quantity, part number and the code to show */
                lines: visible ? linesOf.get(Number(r.id)) || [] : [],
            });
        }
        return out;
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
            poNumber: String(q.poNumber || ''),
            vatNumber: String(q.customerVatNumber || ''),
        };
        const render = (t: string) => t.replace(/\{\{(\w+)\}\}/g, (_m, k) => vars[k] ?? '');
        return { ok: true, html: customerQuoteMail({ q, cfg, kind: 'quote', body: render(cfg.emailBody || DEFAULT_CONFIG.emailBody), quoteUrl: url }).html };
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
    /** Expire quotes whose validity has passed (free), one by one so each gets its trail entry and event. */
    async expireOverdue(batch = 500): Promise<number> {
        const rows = await this.db.query(
            `SELECT id FROM quotation WHERE status IN ('sent','viewed') AND validUntil IS NOT NULL AND validUntil < NOW() ORDER BY id LIMIT ${Math.max(1, Math.min(5000, batch))}`);
        let n = 0;
        for (const r of rows) {
            const res = await this.db.query(
                `UPDATE quotation SET status='expired', updatedAt=NOW() WHERE id = ? AND status IN ('sent','viewed') AND validUntil IS NOT NULL AND validUntil < NOW()`,
                [r.id], { needAffected: true });
            if (Number(res?.affectedRows || 0) === 1) {
                n++;
                await this.logEvent(Number(r.id), 'expired', 'Validity ended');
            }
        }
        if (n) Logger.info(`marked ${n} quote(s) expired`, loggerCtx);
        return n;
    }

    /** Claim one reminder (its column still empty), send it, and release the claim when the e-mail fails. */
    private async remind(r: any, cfg: QuoteChannelConfig, column: 'chaserSentAt' | 'expiryReminderSentAt', kind: 'chaser' | 'expiry'): Promise<boolean> {
        const claim = await this.db.query(
            `UPDATE quotation SET ${column} = NOW() WHERE id = ? AND ${column} IS NULL`, [r.id], { needAffected: true });
        if (Number(claim?.affectedRows || 0) !== 1) return false;
        const q = await this.getQuote(Number(r.id));
        const res = q ? await this.deliverEmail(q, cfg, kind) : { ok: false };
        if (res.ok) return true;
        await this.db.query(`UPDATE quotation SET ${column} = NULL WHERE id = ?`, [r.id]).catch(() => undefined);
        return false;
    }

    /** The hourly reminders (free): one chaser for an unopened quote, one expires-soon reminder. */
    /**
     * `holdExpiry`: quotes whose expiry reminder waits this pass (their
     * last-chance price e-mail just failed for the first time and is tried
     * again next hour; see QuotationProService.takeReminderHolds).
     */
    async runChasers(holdExpiry: ReadonlySet<number> = new Set()): Promise<{ chasers: number; expiryReminders: number }> {
        const out = { chasers: 0, expiryReminders: 0 };
        const configs = await this.getAllConfigs();
        for (const cfg of configs) {
            if (cfg.chaserEnabled) {
                const rows = await this.db.query(
                    `SELECT id FROM quotation
                     WHERE channelId = ? AND status = 'sent' AND viewedAt IS NULL AND chaserSentAt IS NULL
                       AND sentAt IS NOT NULL AND sentAt < DATE_SUB(NOW(), INTERVAL ? DAY)
                       AND (validUntil IS NULL OR validUntil > NOW()) ORDER BY id LIMIT 25`,
                    [cfg.channelId, cfg.chaserAfterDays]);
                for (const r of rows) {
                    if (await this.remind(r, cfg, 'chaserSentAt', 'chaser')) {
                        await this.logEvent(r.id, 'chaser_sent', 'Unopened-quote reminder emailed');
                        out.chasers++;
                    }
                }
            }
            if (cfg.expiryReminderDays > 0) {
                const rows = await this.db.query(
                    `SELECT id FROM quotation
                     WHERE channelId = ? AND status IN ('sent','viewed') AND expiryReminderSentAt IS NULL
                       AND validUntil IS NOT NULL AND validUntil > NOW()
                       AND validUntil < DATE_ADD(NOW(), INTERVAL ? DAY) ORDER BY validUntil LIMIT 25`,
                    [cfg.channelId, cfg.expiryReminderDays]);
                for (const r of rows) {
                    if (holdExpiry.has(Number(r.id))) continue;
                    if (await this.remind(r, cfg, 'expiryReminderSentAt', 'expiry')) {
                        await this.logEvent(r.id, 'expiry_reminder_sent', 'Expiry reminder emailed');
                        out.expiryReminders++;
                    }
                }
            }
        }
        return out;
    }

    // ── Stats ───────────────────────────────────────────────────────────
    /** Per-currency sums: money is never added across currencies. */
    private static byCurrency(rows: any[], value = 'value'): Record<string, number> {
        const out: Record<string, number> = {};
        for (const r of rows) {
            const v = Number(r?.[value] || 0);
            if (!v) continue;
            const c = String(r.currency || 'GBP').toUpperCase();
            out[c] = (out[c] || 0) + v;
        }
        return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
    }

    /**
     * KPIs for the Quotes tab. Money is reported per currency (B5): every
     * value is a `{ GBP: …, EUR: … }` map in minor units.
     */
    async stats(channelId: number | null): Promise<any> {
        const where = channelId ? 'WHERE channelId = ?' : '';
        const params = channelId ? [channelId] : [];
        const rows = await this.db.query(
            `SELECT status, currency, COUNT(*) AS n, SUM(totalPence) AS value FROM quotation ${where} GROUP BY status, currency`, params);
        const statusMap = new Map<string, { status: string; n: number; rows: any[] }>();
        for (const r of rows) {
            const e = statusMap.get(r.status) || { status: r.status, n: 0, rows: [] as any[] };
            e.n += Number(r.n || 0); e.rows.push(r);
            statusMap.set(r.status, e);
        }
        const byStatus = [...statusMap.values()].map(e => ({ status: e.status, n: e.n, valueByCurrency: QuotationService.byCurrency(e.rows) }));
        const pipeline = QuotationService.byCurrency(rows.filter((r: any) => r.status === 'sent' || r.status === 'viewed'));
        const [resp] = await this.db.query(
            `SELECT COUNT(*) AS n, AVG(TIMESTAMPDIFF(SECOND, sentAt, respondedAt)) AS avgSeconds
             FROM quotation ${where ? where + ' AND' : 'WHERE'} respondedAt IS NOT NULL AND sentAt IS NOT NULL`, params);
        const [last30] = await this.db.query(
            `SELECT COUNT(*) AS sent, SUM(CASE WHEN status IN ('accepted','converted') THEN 1 ELSE 0 END) AS won
             FROM quotation ${where ? where + ' AND' : 'WHERE'} sentAt > DATE_SUB(NOW(), INTERVAL 30 DAY)`, params);
        const sent30 = Number(last30?.sent || 0);
        const [req] = await this.db.query(
            `SELECT COUNT(*) AS n, MIN(requestedAt) AS oldest FROM quotation ${where ? where + ' AND' : 'WHERE'} status = 'requested'`, params);
        // Value won: quotes the customer accepted in the last 30 days (by response date, not send date), per currency.
        const won30 = await this.db.query(
            `SELECT currency, COUNT(*) AS n, SUM(totalPence) AS value
             FROM quotation ${where ? where + ' AND' : 'WHERE'} respondedAt > DATE_SUB(NOW(), INTERVAL 30 DAY) AND status IN ('accepted','converted')
             GROUP BY currency`, params).catch(() => []);
        return {
            byStatus,
            pipelineByCurrency: pipeline,
            requests: { open: Number(req?.n || 0), oldestAt: req?.oldest || null },
            avgResponseHours: resp?.avgSeconds ? Math.round(Number(resp.avgSeconds) / 360) / 10 : null,
            last30: {
                sent: sent30, won: Number(last30?.won || 0),
                winRate: sent30 ? Math.round((Number(last30?.won || 0) / sent30) * 100) : null,
                valueWonByCurrency: QuotationService.byCurrency(won30),
                accepted: won30.reduce((a: number, r: any) => a + Number(r.n || 0), 0),
            },
        };
    }

    /**
     * The last 12 calendar months (free): per month, quotes created, sent and
     * accepted, the win rate on quotes sent that month, and the value won per
     * currency (by the month the customer accepted).
     */
    async monthlyReport(channelId: number | null, now: Date = new Date()): Promise<{ months: any[]; currencies: string[] }> {
        const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
        const chan = channelId ? ' AND channelId = ?' : '';
        const p = (extra: any[] = []) => [start, ...(channelId ? [channelId] : []), ...extra];
        const created = await this.db.query(
            `SELECT EXTRACT(YEAR FROM createdAt) AS y, EXTRACT(MONTH FROM createdAt) AS m, COUNT(*) AS n
             FROM quotation WHERE createdAt >= ?${chan} GROUP BY EXTRACT(YEAR FROM createdAt), EXTRACT(MONTH FROM createdAt)`, p());
        const sent = await this.db.query(
            `SELECT EXTRACT(YEAR FROM sentAt) AS y, EXTRACT(MONTH FROM sentAt) AS m, COUNT(*) AS n,
                    SUM(CASE WHEN status IN ('accepted','converted') THEN 1 ELSE 0 END) AS won
             FROM quotation WHERE sentAt >= ?${chan} GROUP BY EXTRACT(YEAR FROM sentAt), EXTRACT(MONTH FROM sentAt)`, p());
        const won = await this.db.query(
            `SELECT EXTRACT(YEAR FROM respondedAt) AS y, EXTRACT(MONTH FROM respondedAt) AS m, currency, COUNT(*) AS n, SUM(totalPence) AS value
             FROM quotation WHERE respondedAt >= ?${chan} AND status IN ('accepted','converted')
             GROUP BY EXTRACT(YEAR FROM respondedAt), EXTRACT(MONTH FROM respondedAt), currency`, p());
        const key = (y: any, m: any) => `${Number(y)}-${String(Number(m)).padStart(2, '0')}`;
        const months: any[] = [];
        for (let i = 0; i < 12; i++) {
            const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
            months.push({ month: key(d.getUTCFullYear(), d.getUTCMonth() + 1), created: 0, sent: 0, sentWon: 0, accepted: 0, winRatePct: null as number | null, wonByCurrency: {} as Record<string, number> });
        }
        const at = (y: any, m: any) => months.find(x => x.month === key(y, m));
        for (const r of created) { const e = at(r.y, r.m); if (e) e.created += Number(r.n || 0); }
        for (const r of sent) { const e = at(r.y, r.m); if (e) { e.sent += Number(r.n || 0); e.sentWon += Number(r.won || 0); } }
        const currencies = new Set<string>();
        for (const r of won) {
            const e = at(r.y, r.m);
            if (!e) continue;
            e.accepted += Number(r.n || 0);
            const c = String(r.currency || 'GBP').toUpperCase();
            if (Number(r.value || 0)) { e.wonByCurrency[c] = (e.wonByCurrency[c] || 0) + Number(r.value); currencies.add(c); }
        }
        for (const e of months) e.winRatePct = e.sent ? Math.round((e.sentWon / e.sent) * 1000) / 10 : null;
        return { months, currencies: [...currencies].sort() };
    }

    // ── Usage figures (evaluation + heartbeat stats, weekly report, widget) ──
    /** The store's main currency: the default channel's, else the first channel config's, else GBP. */
    async primaryCurrency(): Promise<string> {
        try {
            const ch: any = await this.channelService.getDefaultChannel();
            if (ch?.defaultCurrencyCode) return String(ch.defaultCurrencyCode).toUpperCase();
            const cfg = await this.getConfig(Number(ch?.id) || 1);
            return String(cfg.currency || 'GBP').toUpperCase();
        } catch { return 'GBP'; }
    }

    /** Value won (accepted, by response date) in `[from, to)`, per currency. */
    async periodWonByCurrency(from: Date, to: Date): Promise<Record<string, number>> {
        const rows = await this.db.query(
            `SELECT currency, SUM(totalPence) AS value FROM quotation
             WHERE respondedAt >= ? AND respondedAt < ? AND status IN ('accepted','converted') GROUP BY currency`, [from, to]).catch(() => []);
        return QuotationService.byCurrency(rows);
    }

    /**
     * Counts for one period `[from, to)`:
     *  - quotesCreated / quotesSent / requestsReceived — by their own timestamp
     *  - quotesAccepted — accepted (or since converted) with the customer's
     *    response inside the period
     *  - valueWonPence — the value of those, in the store's main currency only
     *    (never summed across currencies; see periodWonByCurrency for the rest)
     *  - winRatePct — of the quotes *sent* in the period, the share accepted so far
     * Every event also bumps `updatedAt`, so the scan is bounded by it.
     */
    async periodStats(from: Date, to: Date): Promise<Record<string, number>> {
        try {
            const currency = await this.primaryCurrency();
            const [row] = await this.db.query(
                `SELECT SUM(CASE WHEN createdAt >= ? AND createdAt < ? THEN 1 ELSE 0 END) AS created,
                        SUM(CASE WHEN sentAt >= ? AND sentAt < ? THEN 1 ELSE 0 END) AS sent,
                        SUM(CASE WHEN sentAt >= ? AND sentAt < ? AND status IN ('accepted','converted') THEN 1 ELSE 0 END) AS sentWon,
                        SUM(CASE WHEN respondedAt >= ? AND respondedAt < ? AND status IN ('accepted','converted') THEN 1 ELSE 0 END) AS accepted,
                        SUM(CASE WHEN respondedAt >= ? AND respondedAt < ? AND status IN ('accepted','converted') AND currency = ? THEN totalPence ELSE 0 END) AS wonPence,
                        SUM(CASE WHEN requestedAt >= ? AND requestedAt < ? THEN 1 ELSE 0 END) AS requests
                 FROM quotation WHERE updatedAt >= ?`,
                [from, to, from, to, from, to, from, to, from, to, currency, from, to, from]);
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

    /**
     * The figures as report lines. Value won is one line per currency when
     * quotes were won in more than one currency, or in a currency other than
     * GBP (the report's money format): never one sum across currencies.
     */
    private toDigestStats(current: Record<string, number>, previous?: Record<string, number>, wonByCurrency?: Record<string, number>): DigestStat[] {
        const out: DigestStat[] = [];
        for (const d of STAT_DEFS) {
            const won = wonByCurrency ? Object.entries(wonByCurrency).filter(([, v]) => v) : [];
            if (d.key === 'valueWonPence' && (won.length > 1 || (won.length === 1 && won[0][0] !== 'GBP'))) {
                out.push({
                    key: d.key, label: d.label, format: 'text',
                    value: won.length, previous: null,
                    text: won.map(([c, v]) => formatMoney(v, c)).join(' + '),
                });
                continue;
            }
            out.push({
                key: d.key, label: d.label, format: d.format,
                value: d.key === 'valueWonPence' && wonByCurrency ? Number(wonByCurrency.GBP || 0) : Number(current[d.key] || 0),
                previous: previous ? Number(previous[d.key] || 0) : null,
            });
        }
        return out;
    }

    /** Top three non-zero 30-day figures, formatted for the admin banner. */
    async recentStats(): Promise<{ label: string; value: string }[]> {
        const now = new Date();
        const from = new Date(now.getTime() - 30 * DAY_MS);
        const stats = this.toDigestStats(await this.evalStats(), undefined, await this.periodWonByCurrency(from, now));
        return stats.filter(s => s.value > 0).slice(0, 3).map(s => ({ label: s.label, value: formatStat(s) }));
    }

    /** Three headline figures for the dashboard widget (last 7 days); value won per currency. */
    async widgetStats(): Promise<{ label: string; value: string }[]> {
        const now = new Date();
        const from = new Date(now.getTime() - 7 * DAY_MS);
        const stats = this.toDigestStats(await this.periodStats(from, now), undefined, await this.periodWonByCurrency(from, now));
        const pick = (key: string, label: string) => {
            const st = stats.find(x => x.key === key)!;
            return { label, value: formatStat(st) };
        };
        return [pick('quotesSent', 'Quotes sent'), pick('quotesAccepted', 'Accepted'), pick('valueWonPence', 'Value won')];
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
        const [current, previous, setup, won] = await Promise.all([
            this.periodStats(from, to),
            this.periodStats(new Date(from.getTime() - (to.getTime() - from.getTime())), from),
            this.setupChecklist(),
            this.periodWonByCurrency(from, to),
        ]);
        const adminUrl = this.adminUrl();
        const tips: DigestTip[] = setup.items.filter(i => !i.done).slice(0, 3)
            .map(i => ({ title: i.label, body: i.hint, url: i.url || adminUrl || undefined, linkLabel: i.url && i.url !== adminUrl ? 'Read how' : 'Open in Admin' }));
        let storeName: string | null = null;
        let logoUrl: string | null = null;
        let accentColor: string | null = null;
        try {
            const ch: any = await this.channelService.getDefaultChannel();
            const cfg = await this.getConfig(Number(ch?.id) || 1);
            storeName = cfg.businessName || null;
            // The report wears the store's own look, as the quote e-mails do.
            logoUrl = cfg.logoUrl || null;
            accentColor = cfg.accentColor || null;
        } catch { storeName = null; }
        const status = hooks?.licence() ?? null;
        return {
            stats: this.toDigestStats(current, previous, won),
            tips,
            tier: hooks?.tier() ?? 'free',
            licence: describeLicence(status),
            evalState: hooks?.evalState() ?? null,
            adminUrl,
            premiumFeatures: PREMIUM_FEATURES,
            storeName,
            logoUrl,
            accentColor,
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
