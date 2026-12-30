"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var QuotationService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuotationService = exports.STAT_DEFS = exports.PREMIUM_FEATURES = void 0;
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
const common_1 = require("@nestjs/common");
const core_1 = require("@vendure/core");
const crypto = __importStar(require("crypto"));
const nodemailer = __importStar(require("nodemailer"));
const vendure_licence_sdk_1 = require("@huloglobal/vendure-licence-sdk");
const catalogue_search_1 = require("./catalogue-search");
const pricing_1 = require("./pricing");
const quote_version_1 = require("./quote-version");
const expiry_offer_1 = require("./expiry-offer");
const quote_total_1 = require("./quote-total");
const templates_1 = require("./templates");
const emails_1 = require("./emails");
const events_1 = require("./events");
const pdf_1 = require("./pdf");
const part_numbers_1 = require("./part-numbers");
const references_1 = require("./references");
const types_1 = require("./types");
const loggerCtx = 'Quotations';
const PLUGIN_ID = 'vendure-plugin-quotations';
const PLUGIN_NAME = 'Quotations';
const DAY_MS = 86400000;
/**
 * What the free tier does not have — shown on the admin banners and in the
 * weekly report. Free: building, sending (and test-sending, marking as sent),
 * the customer page with accept/decline, the PDF, storefront requests,
 * "My quotes", the chaser and expiry reminder, auto-expiry, HULO Payments pay
 * links on acceptance, EventBus events, KPIs and the 12-month report.
 */
exports.PREMIUM_FEATURES = [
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
exports.STAT_DEFS = [
    { key: 'quotesCreated', label: 'quotes created', format: 'count' },
    { key: 'quotesSent', label: 'quotes sent', format: 'count' },
    { key: 'quotesAccepted', label: 'quotes accepted', format: 'count' },
    { key: 'valueWonPence', label: 'won from accepted quotes', format: 'pence' },
    { key: 'requestsReceived', label: 'quote requests received from your storefront', format: 'count' },
    { key: 'winRatePct', label: 'win rate on quotes sent', format: 'percent' },
];
/**
 * The weekly report scheduler, held back while premium is off (the report is
 * a premium feature): ticks do nothing then, and the clock is not moved, so
 * the report resumes on the next due Monday once a licence is active.
 */
class PremiumDigest extends vendure_licence_sdk_1.WeeklyDigest {
    constructor(opts, premium) {
        super(opts);
        this.premium = premium;
    }
    async tick(now = new Date()) {
        if (!this.premium())
            return false;
        return super.tick(now);
    }
}
/** statuses a customer can still respond from */
const OPEN_STATUSES = ['sent', 'viewed'];
/** statuses an admin can still edit */
const EDITABLE_STATUSES = ['requested', 'draft', 'sent', 'viewed'];
/** public quote-request throttle: per client address, sliding hour */
const REQUESTS_PER_HOUR = 10;
/** request acknowledgements: at most one per recipient per day, and this many per hour per process */
const ACKS_PER_HOUR = 30;
/** quote requests per e-mail address per hour, counted in the database (so across processes and restarts) */
const REQUESTS_PER_EMAIL_PER_HOUR = 10;
let QuotationService = QuotationService_1 = class QuotationService {
    initDigest(hooks) {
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
    digest() { return this.weeklyDigest; }
    initPurchaseClaim(hooks) {
        if (!this.purchaseClaim) {
            this.purchaseClaim = new vendure_licence_sdk_1.PurchaseClaimClient({ ...hooks, query: (sql, params, opts) => this.db.query(sql, params, opts) });
        }
        return this.purchaseClaim;
    }
    constructor(connection, channelService, orderService, eventBus, requestContextService, customerService, configService) {
        this.connection = connection;
        this.channelService = channelService;
        this.orderService = orderService;
        this.eventBus = eventBus;
        this.requestContextService = requestContextService;
        this.customerService = customerService;
        this.configService = configService;
        this.options = {};
        this.licenceStore = new vendure_licence_sdk_1.LicenceStore((sql, params, opts) => (0, vendure_licence_sdk_1.adapterFor)(this.connection.rawConnection).query(sql, params, opts));
        /** Small per-plugin settings (weekly report recipient, dismissed set-up items, trial lead). */
        this.prefs = new vendure_licence_sdk_1.PluginPrefs((sql, params, opts) => (0, vendure_licence_sdk_1.adapterFor)(this.connection.rawConnection).query(sql, params, opts), PLUGIN_ID);
        // Weekly report (hooks come from the plugin class, like the purchase claim).
        this.digestHooks = null;
        this.weeklyDigest = null;
        // Buy-from-admin auto-install (hooks are supplied by the controller so
        // this file never imports the plugin class).
        this.purchaseClaim = null;
        // ── Premium + extension hooks (supplied by the plugin class and the companion services) ──
        this.premiumCheck = () => false;
        this.preSendGates = [];
        this.trailListeners = [];
        // ── Part numbers (0.13.0) ───────────────────────────────────────────
        this.partCfg = null;
        this.mailer = null;
        // ── Customer-initiated quote requests ───────────────────────────────
        this.requestHits = new Map();
        this.ackSentAt = new Map();
        this.ackHour = { hour: -1, n: 0 };
        // ── Product search for the editor ───────────────────────────────────
        /** Per channel+language: which catalogue the search reads (see catalogue-search.ts); re-checked every minute. */
        this.catalogueSources = new Map();
        /** Payment / deposit text and buttons for the customer page (filled in by the payment service). */
        this.pageExtrasProvider = null;
    }
    get db() { return (0, vendure_licence_sdk_1.adapterFor)(this.connection.rawConnection); }
    /** The SQL adapter (MariaDB/MySQL/Postgres) the companion services share. */
    get sql() { return this.db; }
    setOptions(o) { this.options = o || {}; }
    getOptions() { return this.options; }
    setPremiumCheck(fn) { this.premiumCheck = fn; }
    /** Licensed, or inside the evaluation. */
    isPremium() { try {
        return !!this.premiumCheck();
    }
    catch {
        return false;
    } }
    addPreSendGate(gate) { this.preSendGates.push(gate); }
    /** The first refusal from a gate, or null. Test sends go through the gates too (they decide whether to hold them). */
    async preSend(q, mode, actor) {
        for (const g of this.preSendGates) {
            const r = await g(q, mode, actor).catch((e) => `Could not check the quote before sending: ${(e === null || e === void 0 ? void 0 : e.message) || e}`);
            if (r)
                return r;
        }
        return null;
    }
    onTrail(fn) { this.trailListeners.push(fn); }
    /** A request context on the quote's channel for work no admin started (the customer page, the cron, payment events). */
    async systemCtx(channelId) {
        const channel = await this.channelService.findOne(core_1.RequestContext.empty(), channelId).catch(() => undefined)
            || await this.channelService.getDefaultChannel().catch(() => undefined);
        if (this.requestContextService && channel) {
            return this.requestContextService.create({ apiType: 'admin', channelOrToken: channel });
        }
        return core_1.RequestContext.empty();
    }
    async onModuleInit() {
        await this.ensureSchema();
        // Checks the partNumbers option against the host's custom fields now, so a problem is in the start-up log.
        this.partNumberConfig();
        await this.repairDoubleVatRequests();
        await this.licenceStore.ensureTable();
        await this.prefs.ensureTable();
    }
    async loadStoredLicenceKey() { return this.licenceStore.load(PLUGIN_ID); }
    async storeLicenceKey(key) { return this.licenceStore.save(PLUGIN_ID, key); }
    async clearStoredLicenceKey() { return this.licenceStore.clear(PLUGIN_ID); }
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
        await this.db.query(`ALTER TABLE quotation ADD UNIQUE INDEX IF NOT EXISTS uq_q_channel_ref (channelId, reference)`).catch((e) => core_1.Logger.warn(`could not add unique reference index: ${e.message}`, loggerCtx));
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
    rowToConfig(row, code) {
        var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _o, _p, _q, _r, _s, _t, _u, _v, _w, _x, _y, _z;
        return {
            channelId: row.channelId,
            channelCode: code,
            numberPrefix: (_a = row.numberPrefix) !== null && _a !== void 0 ? _a : types_1.DEFAULT_CONFIG.numberPrefix,
            nextNumber: Number((_b = row.nextNumber) !== null && _b !== void 0 ? _b : 1),
            defaultValidityDays: Number((_c = row.defaultValidityDays) !== null && _c !== void 0 ? _c : types_1.DEFAULT_CONFIG.defaultValidityDays),
            defaultVatRate: Number((_d = row.defaultVatRate) !== null && _d !== void 0 ? _d : types_1.DEFAULT_CONFIG.defaultVatRate),
            defaultTerms: (_e = row.defaultTerms) !== null && _e !== void 0 ? _e : types_1.DEFAULT_CONFIG.defaultTerms,
            businessName: (_f = row.businessName) !== null && _f !== void 0 ? _f : '',
            replyTo: (_g = row.replyTo) !== null && _g !== void 0 ? _g : '',
            notifyEmail: (_h = row.notifyEmail) !== null && _h !== void 0 ? _h : '',
            currency: (_j = row.currency) !== null && _j !== void 0 ? _j : 'GBP',
            logoUrl: (_k = row.logoUrl) !== null && _k !== void 0 ? _k : '',
            accentColor: (_l = row.accentColor) !== null && _l !== void 0 ? _l : types_1.DEFAULT_CONFIG.accentColor,
            chaserEnabled: !!Number((_o = row.chaserEnabled) !== null && _o !== void 0 ? _o : 1),
            chaserAfterDays: Number((_p = row.chaserAfterDays) !== null && _p !== void 0 ? _p : 3),
            expiryReminderDays: Number((_q = row.expiryReminderDays) !== null && _q !== void 0 ? _q : 3),
            expiryOfferEnabled: !!Number((_r = row.expiryOfferEnabled) !== null && _r !== void 0 ? _r : 0),
            expiryOfferPercent: (0, expiry_offer_1.clampOfferPercent)(row.expiryOfferPercent, types_1.DEFAULT_CONFIG.expiryOfferPercent),
            expiryOfferDays: (0, expiry_offer_1.clampOfferDays)(row.expiryOfferDays, types_1.DEFAULT_CONFIG.expiryOfferDays),
            emailSubject: row.emailSubject || types_1.DEFAULT_CONFIG.emailSubject,
            emailBody: row.emailBody || types_1.DEFAULT_CONFIG.emailBody,
            notifyOnView: !!Number((_s = row.notifyOnView) !== null && _s !== void 0 ? _s : 0),
            websiteUrl: (_t = row.websiteUrl) !== null && _t !== void 0 ? _t : '',
            phone: (_u = row.phone) !== null && _u !== void 0 ? _u : '',
            addressText: (_v = row.addressText) !== null && _v !== void 0 ? _v : '',
            footerNote: (_w = row.footerNote) !== null && _w !== void 0 ? _w : '',
            acceptRequests: !!Number((_x = row.acceptRequests) !== null && _x !== void 0 ? _x : 1),
            requestAckBody: row.requestAckBody || types_1.DEFAULT_CONFIG.requestAckBody,
            payLinkOnAccept: !!Number((_y = row.payLinkOnAccept) !== null && _y !== void 0 ? _y : 0),
            attachPdf: !!Number((_z = row.attachPdf) !== null && _z !== void 0 ? _z : 0),
        };
    }
    async getConfig(channelId) {
        const rows = await this.db.query(`SELECT * FROM quotation_config WHERE channelId = ?`, [channelId]);
        return rows.length ? this.rowToConfig(rows[0]) : { ...types_1.DEFAULT_CONFIG, channelId };
    }
    async getAllConfigs() {
        const channels = await this.db.query(`SELECT id AS channelId, code AS channelCode, \`pricesIncludeTax\` AS pricesIncludeTax FROM channel ORDER BY id`);
        const rows = await this.db.query(`SELECT * FROM quotation_config`).catch(() => []);
        return channels.map((ch) => {
            const existing = rows.find((r) => r.channelId === ch.channelId);
            const cfg = existing ? this.rowToConfig(existing, ch.channelCode)
                : { ...types_1.DEFAULT_CONFIG, channelId: ch.channelId, channelCode: ch.channelCode };
            // Read-only: new quotes on this channel price catalogue lines inc. VAT when it is set.
            return { ...cfg, channelPricesIncludeTax: (0, pricing_1.isInclusive)(ch) };
        });
    }
    async saveConfig(c) {
        await this.db.query(`INSERT INTO quotation_config (channelId, numberPrefix, nextNumber, defaultValidityDays, defaultVatRate, defaultTerms,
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
            c.expiryOfferEnabled ? 1 : 0, (0, expiry_offer_1.clampOfferPercent)(c.expiryOfferPercent), (0, expiry_offer_1.clampOfferDays)(c.expiryOfferDays)], { conflictColumns: ['channelId'] });
    }
    /** Whether the channel's catalogue prices include tax (Vendure's Channel.pricesIncludeTax). */
    async channelTax(channelId) {
        const [row] = await this.db.query(`SELECT \`pricesIncludeTax\` AS pricesIncludeTax FROM channel WHERE id = ?`, [channelId]).catch(() => []);
        return { pricesIncludeTax: (0, pricing_1.isInclusive)(row) };
    }
    /**
     * Before 0.10.1 a storefront request on a "prices include tax" channel was
     * priced from the VAT-inclusive catalogue price and VAT was added again.
     * Requests nobody has touched yet (status `requested`, never edited, never
     * sent) are re-priced here, once, with the VAT split out of the price; the
     * trail records the old and new totals. Anything sent or edited is left
     * alone (see the README for the read-only check). Returns the references fixed.
     */
    async repairDoubleVatRequests() {
        const rows = await this.db.query(`SELECT q.id FROM quotation q JOIN channel ch ON ch.id = q.channelId
             WHERE q.status = 'requested' AND q.pricesIncludeTax = 0 AND ch.\`pricesIncludeTax\` IS TRUE
               AND q.createdBy LIKE 'customer:%' AND q.sentAt IS NULL
               AND NOT EXISTS (SELECT 1 FROM quotation_event e WHERE e.quoteId = q.id AND e.type IN ('updated', 'sent', 'repriced'))`, []).catch((e) => { core_1.Logger.warn(`double-VAT request check failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx); return []; });
        const fixed = [];
        for (const r of rows) {
            const q = await this.getQuote(Number(r.id));
            if (!q)
                continue;
            const lines = (q.lines || []).map((l) => ({ ...l, quantity: Number(l.quantity), unitPricePence: Number(l.unitPricePence), lineDiscountPercent: Number(l.lineDiscountPercent) }));
            const t = (0, pricing_1.quoteTotals)(lines, q.discountType || 'none', Number(q.discountValue || 0), Number(q.vatRate), true);
            const res = await this.db.query(`UPDATE quotation SET pricesIncludeTax = 1, subTotalPence = ?, discountPence = ?, vatPence = ?, totalPence = ?, updatedAt = NOW()
                 WHERE id = ? AND status = 'requested' AND pricesIncludeTax = 0`, [t.subTotalPence, t.discountPence, t.vatPence, t.totalPence, q.id], { needAffected: true });
            if (Number((res === null || res === void 0 ? void 0 : res.affectedRows) || 0) !== 1)
                continue;
            await this.logEvent(Number(q.id), 'repriced', `Re-priced: the catalogue prices already include VAT, which had been added again (total ${(0, pricing_1.formatMoney)(Number(q.totalPence), q.currency)} → ${(0, pricing_1.formatMoney)(t.totalPence, q.currency)} inc. VAT ${(0, pricing_1.formatMoney)(t.vatPence, q.currency)})`, 'system');
            fixed.push(String(q.reference));
        }
        if (fixed.length)
            core_1.Logger.info(`Re-priced ${fixed.length} untouched storefront request(s) that had VAT added twice: ${fixed.join(', ')}`, loggerCtx);
        return fixed;
    }
    // ── Reference numbering ─────────────────────────────────────────────
    /** Atomically claims the next quote number for a channel. */
    async nextReference(channelId) {
        const cfg = await this.getConfig(channelId);
        // Make sure the config row exists (no-op when it does).
        await this.db.query(`INSERT INTO quotation_config (channelId, nextNumber) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE nextNumber = quotation_config.nextNumber`, [channelId, cfg.nextNumber], { conflictColumns: ['channelId'] });
        // Claim a number with a compare-and-set so two concurrent creates can
        // never read the same value (portable across MariaDB and Postgres).
        for (let attempt = 0; attempt < 20; attempt++) {
            const [row] = await this.db.query(`SELECT numberPrefix, nextNumber FROM quotation_config WHERE channelId = ?`, [channelId]);
            const current = Number((row === null || row === void 0 ? void 0 : row.nextNumber) || 1);
            const res = await this.db.query(`UPDATE quotation_config SET nextNumber = ? WHERE channelId = ? AND nextNumber = ?`, [current + 1, channelId, current], { needAffected: true });
            if (Number((res === null || res === void 0 ? void 0 : res.affectedRows) || 0) === 1) {
                const prefix = (row === null || row === void 0 ? void 0 : row.numberPrefix) || cfg.numberPrefix || 'Q-';
                return `${prefix}${new Date().getFullYear()}-${String(current).padStart(4, '0')}`;
            }
        }
        throw new Error('Could not allocate a quote number — please try again');
    }
    /**
     * The `partNumbers` option, checked once per options object against the
     * host's Vendure config: the custom field must be a single, unencrypted
     * text field on ProductVariant and the pattern must compile. Otherwise
     * part numbers are not taken from the catalogue (one warning in the log);
     * the label, `hideSku` and part numbers typed by staff still apply.
     */
    partNumberConfig() {
        const opts = this.options.partNumbers;
        if (this.partCfg && this.partCfg.opts === opts)
            return this.partCfg.resolved;
        const resolved = this.resolvePartNumbers(opts);
        this.partCfg = { opts, resolved };
        if (resolved.configured && !resolved.fromCatalogue) {
            core_1.Logger.warn(`partNumbers: ${resolved.reason}. Part numbers will not be taken from the catalogue; ` +
                `part numbers typed on quote lines${resolved.display.hideSku ? ' and hideSku' : ''} still apply.`, loggerCtx);
        }
        return resolved;
    }
    resolvePartNumbers(opts) {
        var _a;
        const display = (0, part_numbers_1.partDisplay)(opts);
        const off = (reason) => ({
            configured: !!opts, fromCatalogue: false, customField: String((opts === null || opts === void 0 ? void 0 : opts.customField) || ''), column: '', localized: false, pattern: null, display, reason,
        });
        if (!opts)
            return off('not configured');
        const field = (0, part_numbers_1.checkVariantCustomField)((_a = this.configService) === null || _a === void 0 ? void 0 : _a.customFields, opts.customField);
        if (!field.ok)
            return off(field.reason || 'the custom field cannot be used');
        const pattern = (0, part_numbers_1.compilePattern)(opts.pattern);
        if (pattern.error)
            return off(pattern.error);
        const column = this.customFieldColumnName(String(opts.customField), field.localized);
        if (!(0, part_numbers_1.isSafeColumn)(column))
            return off(`the database column of "${opts.customField}" could not be resolved`);
        return { configured: true, fromCatalogue: true, customField: String(opts.customField), column, localized: field.localized, pattern: pattern.re, display };
    }
    /** The custom field's column, from TypeORM's metadata (any naming strategy), else Vendure's default naming. */
    customFieldColumnName(name, localized) {
        try {
            const meta = this.connection.rawConnection.getMetadata(localized ? core_1.ProductVariantTranslation : core_1.ProductVariant);
            const col = meta.findColumnWithPropertyPath(`customFields.${name}`);
            if (col === null || col === void 0 ? void 0 : col.databaseName)
                return col.databaseName;
        }
        catch { /* not initialised (tests): the default naming below */ }
        return (0, part_numbers_1.customFieldColumn)(name);
    }
    /** How line codes are shown to customers (label, hideSku). */
    partNumberDisplay() { return this.partNumberConfig().display; }
    /** For the admin page: whether part numbers are on, where they come from, and how they show. */
    partNumberSettings() {
        const p = this.partNumberConfig();
        return {
            configured: p.configured, fromCatalogue: p.fromCatalogue, customField: p.customField, label: p.display.label, hideSku: p.display.hideSku,
            problem: p.configured && !p.fromCatalogue ? p.reason || null : null,
        };
    }
    /** The channel's default language (localized part number fields prefer it). */
    async channelLanguage(channelId) {
        if (!channelId)
            return 'en';
        const [row] = await this.db.query(`SELECT \`defaultLanguageCode\` AS languageCode FROM channel WHERE id = ?`, [channelId]).catch(() => []);
        return String((row === null || row === void 0 ? void 0 : row.languageCode) || 'en');
    }
    /**
     * Each variant's part number that may be shown to customers (the custom
     * field's value, cleaned, matching the pattern), by variant id. Empty when
     * part numbers are not taken from the catalogue. Never throws.
     */
    async catalogueParts(variantIds, channelId) {
        const out = new Map();
        const p = this.partNumberConfig();
        const ids = [...new Set(variantIds.map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 500);
        if (!p.fromCatalogue || !ids.length)
            return out;
        const partCol = p.column;
        try {
            if (!p.localized) {
                const rows = await this.db.query(`SELECT pv.id AS productVariantId, pv.\`${partCol}\` AS partNumber FROM product_variant pv WHERE pv.id IN (${ids.map(() => '?').join(',')})`, ids);
                for (const r of rows) {
                    const v = (0, part_numbers_1.publishablePartNumber)(r.partNumber, p.pattern);
                    if (v)
                        out.set(Number(r.productVariantId), v);
                }
            }
            else {
                const rows = await this.db.query(`SELECT t.\`baseId\` AS productVariantId, t.\`languageCode\` AS languageCode, t.\`${partCol}\` AS partNumber
                     FROM product_variant_translation t WHERE t.\`baseId\` IN (${ids.map(() => '?').join(',')})`, ids);
                const prefer = [await this.channelLanguage(channelId), 'en'];
                const byId = new Map();
                for (const r of rows)
                    byId.set(Number(r.productVariantId), [...(byId.get(Number(r.productVariantId)) || []), r]);
                for (const [id, list] of byId) {
                    const v = (0, part_numbers_1.pickTranslated)(list, prefer, p.pattern);
                    if (v)
                        out.set(id, v);
                }
            }
        }
        catch (e) {
            core_1.Logger.warn(`part number lookup failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx);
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
    async withPartNumbers(lines, channelId, previous) {
        const carried = (0, part_numbers_1.carryPartNumbers)(lines, previous);
        const missing = carried.filter(l => l.productVariantId && !(0, part_numbers_1.cleanPartNumber)(l.partNumber)).map(l => Number(l.productVariantId));
        const fromCatalogue = missing.length ? await this.catalogueParts(missing, channelId) : new Map();
        return carried.map(l => ({
            ...l,
            partNumber: (0, part_numbers_1.cleanPartNumber)(l.partNumber) || (l.productVariantId ? fromCatalogue.get(Number(l.productVariantId)) || '' : ''),
        }));
    }
    // ── CRUD ────────────────────────────────────────────────────────────
    sanitizeLines(lines) {
        return (lines || [])
            .filter(l => l && (l.description || l.productVariantId))
            .slice(0, 200)
            .map(l => ({
            productVariantId: l.productVariantId ? Number(l.productVariantId) : null,
            sku: String(l.sku || '').slice(0, 64),
            // Left out (undefined): an edit keeps the line's stored part number (see withPartNumbers).
            ...(l.partNumber === undefined ? {} : { partNumber: (0, part_numbers_1.cleanPartNumber)(l.partNumber) }),
            description: String(l.description || '').slice(0, 500),
            quantity: Math.max(1, Math.min(100000, Math.floor(Number(l.quantity) || 1))),
            unitPricePence: Math.max(0, Math.floor(Number(l.unitPricePence) || 0)),
            lineDiscountPercent: Math.min(100, Math.max(0, Number(l.lineDiscountPercent) || 0)),
        }));
    }
    async createQuote(channelId, input, actor) {
        var _a, _b, _c;
        const cfg = await this.getConfig(channelId);
        const lines = await this.withPartNumbers(this.sanitizeLines(input.lines), channelId);
        if (!lines.length)
            throw new Error('A quote needs at least one line');
        const vatRate = (_a = input.vatRate) !== null && _a !== void 0 ? _a : cfg.defaultVatRate;
        const discountType = input.discountType || 'none';
        const discountValue = Number(input.discountValue || 0);
        // Catalogue prices on a "prices include tax" channel already carry VAT: a new quote follows the channel.
        const pricesIncludeTax = typeof input.pricesIncludeTax === 'boolean'
            ? input.pricesIncludeTax : (await this.channelTax(channelId)).pricesIncludeTax;
        const totals = (0, pricing_1.quoteTotals)(lines, discountType, discountValue, vatRate, pricesIncludeTax);
        const reference = await this.nextReference(channelId);
        const token = crypto.randomBytes(24).toString('hex');
        // The validity period; it starts afresh when the quote is first sent (see sendQuote / markSent).
        const validityDays = Math.min(365, Math.max(1, Math.floor(Number(input.validityDays) || cfg.defaultValidityDays || 30)));
        const res = await this.db.query(`INSERT INTO quotation (channelId, reference, status, token, customerId, customerName, customerEmail,
                customerCompany, customerPhone, notes, internalNotes, terms, vatRate, discountType, discountValue,
                currency, validUntil, subTotalPence, discountPence, vatPence, totalPence, createdBy,
                preparedByName, preparedByEmail, validityDays, pricesIncludeTax, poNumber, customerVatNumber, createdAt, updatedAt)
             VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`, [channelId, reference, token, input.customerId || null,
            String(input.customerName || '').slice(0, 190), String(input.customerEmail || '').toLowerCase().slice(0, 190),
            String(input.customerCompany || '').slice(0, 190), String(input.customerPhone || '').slice(0, 64),
            String(input.notes || '').slice(0, 20000), String(input.internalNotes || '').slice(0, 20000), String((_c = (_b = input.terms) !== null && _b !== void 0 ? _b : cfg.defaultTerms) !== null && _c !== void 0 ? _c : '').slice(0, 20000),
            vatRate, discountType, discountValue, (input.currency || cfg.currency || 'GBP').toUpperCase().slice(0, 3),
            validityDays, totals.subTotalPence, totals.discountPence, totals.vatPence, totals.totalPence,
            actor.slice(0, 190),
            String(input.preparedByName || '').slice(0, 190), String(input.preparedByEmail || '').toLowerCase().slice(0, 190),
            validityDays, pricesIncludeTax ? 1 : 0,
            (0, references_1.orNull)((0, references_1.cleanPoNumber)(input.poNumber)), (0, references_1.orNull)((0, references_1.cleanVatNumber)(input.customerVatNumber))], { needInsertId: true });
        const quoteId = Number(res.insertId);
        await this.replaceLines(quoteId, lines);
        await this.logEvent(quoteId, 'created', `Quote ${reference} created`, actor);
        return this.getQuote(quoteId);
    }
    async replaceLines(quoteId, lines) {
        await this.db.query(`DELETE FROM quotation_line WHERE quoteId = ?`, [quoteId]);
        if (!lines.length)
            return;
        // One statement for all lines: the window in which a quote has partial lines is a single INSERT.
        const placeholders = lines.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(',');
        const params = lines.flatMap((l, pos) => [quoteId, pos, l.productVariantId || null, l.sku || '', (0, references_1.orNull)((0, part_numbers_1.cleanPartNumber)(l.partNumber)),
            l.description, l.quantity, l.unitPricePence, l.lineDiscountPercent || 0, (0, pricing_1.lineTotal)(l)]);
        await this.db.query(`INSERT INTO quotation_line (quoteId, position, productVariantId, sku, partNumber, description, quantity, unitPricePence, lineDiscountPercent, totalPence)
             VALUES ${placeholders}`, params);
    }
    async updateQuote(quoteId, input, actor) {
        var _a, _b, _c;
        const existing = await this.getQuote(quoteId);
        if (!existing)
            throw new Error('Quote not found');
        if (!EDITABLE_STATUSES.includes(existing.status)) {
            throw new Error(`A ${existing.status} quote can no longer be edited — create a revision instead`);
        }
        const lines = await this.withPartNumbers(this.sanitizeLines(input.lines), Number(existing.channelId), existing.lines);
        if (!lines.length)
            throw new Error('A quote needs at least one line');
        const vatRate = (_a = input.vatRate) !== null && _a !== void 0 ? _a : existing.vatRate;
        const discountType = input.discountType || 'none';
        const discountValue = Number(input.discountValue || 0);
        const pricesIncludeTax = typeof input.pricesIncludeTax === 'boolean' ? input.pricesIncludeTax : (0, pricing_1.isInclusive)(existing);
        const totals = (0, pricing_1.quoteTotals)(lines, discountType, discountValue, vatRate, pricesIncludeTax);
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
            poNumber: setPo ? (0, references_1.cleanPoNumber)(input.poNumber) : String(existing.poNumber || ''),
            customerVatNumber: setVat ? (0, references_1.cleanVatNumber)(input.customerVatNumber) : String(existing.customerVatNumber || ''),
        };
        await this.db.query(`UPDATE quotation SET customerId=?, customerName=?, customerEmail=?, customerCompany=?, customerPhone=?,
                notes=?, internalNotes=?, terms=?, vatRate=?, discountType=?, discountValue=?, currency=?,
                validUntil=${touchValidity ? 'DATE_ADD(NOW(), INTERVAL ? DAY)' : 'validUntil'},
                validityDays=${touchValidity ? '?' : 'validityDays'},
                subTotalPence=?, discountPence=?, vatPence=?, totalPence=?, pricesIncludeTax=?,
                preparedByName=?, preparedByEmail=?,
                poNumber=${setPo ? '?' : 'poNumber'}, customerVatNumber=${setVat ? '?' : 'customerVatNumber'},
                preOfferTotalPence=NULL, updatedAt=NOW()
             WHERE id = ?`, [input.customerId || null, String(input.customerName || '').slice(0, 190),
            String(input.customerEmail || '').toLowerCase().slice(0, 190), String(input.customerCompany || '').slice(0, 190),
            String(input.customerPhone || '').slice(0, 64), String(input.notes || '').slice(0, 20000), String(input.internalNotes || '').slice(0, 20000),
            String((_c = (_b = input.terms) !== null && _b !== void 0 ? _b : existing.terms) !== null && _c !== void 0 ? _c : '').slice(0, 20000), vatRate, discountType, discountValue,
            (input.currency || existing.currency).toUpperCase().slice(0, 3),
            ...(touchValidity ? [Math.min(365, Math.max(1, Math.floor(newValidity))), Math.min(365, Math.max(1, Math.floor(newValidity)))] : []),
            totals.subTotalPence, totals.discountPence, totals.vatPence, totals.totalPence, pricesIncludeTax ? 1 : 0,
            String(input.preparedByName || '').slice(0, 190), String(input.preparedByEmail || '').toLowerCase().slice(0, 190),
            ...(setPo ? [(0, references_1.orNull)(refs.poNumber)] : []), ...(setVat ? [(0, references_1.orNull)(refs.customerVatNumber)] : []),
            quoteId]);
        await this.replaceLines(quoteId, lines);
        const changed = (0, references_1.describeReferenceChange)(existing, refs);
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
    async setReferences(quoteId, input, actor) {
        const q = await this.getQuote(quoteId);
        if (!q)
            throw new Error('Quote not found');
        const next = {
            poNumber: input.poNumber === undefined ? String(q.poNumber || '') : (0, references_1.cleanPoNumber)(input.poNumber),
            customerVatNumber: input.customerVatNumber === undefined ? String(q.customerVatNumber || '') : (0, references_1.cleanVatNumber)(input.customerVatNumber),
        };
        const changed = (0, references_1.describeReferenceChange)(q, next);
        if (!changed)
            return q;
        await this.db.query(`UPDATE quotation SET poNumber = ?, customerVatNumber = ?, updatedAt = NOW() WHERE id = ?`, [(0, references_1.orNull)(next.poNumber), (0, references_1.orNull)(next.customerVatNumber), quoteId]);
        await this.logEvent(quoteId, 'updated', `Customer references: ${changed}`, actor);
        return this.getQuote(quoteId);
    }
    async deleteQuote(quoteId) {
        const q = await this.getQuote(quoteId);
        if (!q)
            return;
        if (q.status !== 'draft' && q.status !== 'requested')
            throw new Error('Only draft quotes and requests can be deleted — cancel instead');
        await this.publishEvent({ ...q, status: 'deleted' }, 'deleted', `Quote ${q.reference} deleted`);
        await this.db.query(`DELETE FROM quotation_line WHERE quoteId = ?`, [quoteId]);
        await this.db.query(`DELETE FROM quotation_event WHERE quoteId = ?`, [quoteId]);
        for (const t of ['quotation_followup', 'quotation_approval', 'quotation_deposit']) {
            await this.db.query(`DELETE FROM ${t} WHERE quoteId = ?`, [quoteId]).catch(() => undefined);
        }
        await this.db.query(`DELETE FROM quotation WHERE id = ?`, [quoteId]);
    }
    async cancelQuote(quoteId, actor) {
        const q = await this.getQuote(quoteId);
        if (!q)
            throw new Error('Quote not found');
        if (['accepted', 'converted'].includes(q.status))
            throw new Error(`Cannot cancel an ${q.status} quote`);
        await this.db.query(`UPDATE quotation SET status='cancelled', updatedAt=NOW() WHERE id = ?`, [quoteId]);
        await this.logEvent(quoteId, 'cancelled', 'Quote cancelled', actor);
        return this.getQuote(quoteId);
    }
    async duplicateQuote(quoteId, actor, asRevision = false) {
        const q = await this.getQuote(quoteId);
        if (!q)
            throw new Error('Quote not found');
        const created = await this.createQuote(q.channelId, {
            customerId: q.customerId, customerName: q.customerName, customerEmail: q.customerEmail,
            customerCompany: q.customerCompany, customerPhone: q.customerPhone,
            // The VAT number belongs to the customer; a PO number to this deal, so only a revision keeps it.
            customerVatNumber: q.customerVatNumber, poNumber: asRevision ? q.poNumber : null,
            notes: q.notes, internalNotes: q.internalNotes, terms: q.terms,
            vatRate: q.vatRate, pricesIncludeTax: (0, pricing_1.isInclusive)(q), discountType: q.discountType, discountValue: q.discountValue,
            currency: q.currency, validityDays: this.validityDaysOf(q),
            lines: q.lines.map((l) => ({
                // A part number the source line has (from the catalogue or typed) goes with it; an empty one is
                // taken from the catalogue as it is now.
                productVariantId: l.productVariantId, sku: l.sku, partNumber: l.partNumber || '', description: l.description,
                quantity: l.quantity, unitPricePence: l.unitPricePence, lineDiscountPercent: l.lineDiscountPercent,
            })),
        }, actor);
        // A last-chance price the source was given stays in the discount copied above, and the copy never gets a
        // second one on top: it carries the source's offer date and percentage (not the source's earlier total).
        if (q.expiryOfferAt && q.expiryOfferPercent != null) {
            await this.db.query(`UPDATE quotation SET expiryOfferAt = ?, expiryOfferPercent = ? WHERE id = ?`, [q.expiryOfferAt, Number(q.expiryOfferPercent), created.id]);
        }
        if (asRevision) {
            await this.db.query(`UPDATE quotation SET revisionOf = ? WHERE id = ?`, [quoteId, created.id]);
            // The superseded quote must not remain acceptable alongside its revision.
            const closed = await this.db.query(`UPDATE quotation SET status='cancelled', updatedAt=NOW() WHERE id = ? AND status IN ('draft','requested','sent','viewed')`, [quoteId], { needAffected: true });
            await this.logEvent(quoteId, Number((closed === null || closed === void 0 ? void 0 : closed.affectedRows) || 0) ? 'cancelled' : 'duplicated', `Revision ${created.reference} created${Number((closed === null || closed === void 0 ? void 0 : closed.affectedRows) || 0) ? ' — this quote is superseded' : ''}`, actor);
        }
        else {
            await this.logEvent(quoteId, 'duplicated', `Duplicated as ${created.reference}`, actor);
        }
        return this.getQuote(created.id);
    }
    async getQuote(quoteId) {
        const [q] = await this.db.query(`SELECT * FROM quotation WHERE id = ?`, [quoteId]).catch(() => []);
        if (!q)
            return null;
        q.pricesIncludeTax = (0, pricing_1.isInclusive)(q);
        q.lines = await this.db.query(`SELECT * FROM quotation_line WHERE quoteId = ? ORDER BY position`, [quoteId]);
        q.events = await this.db.query(`SELECT type, detail, actor, createdAt FROM quotation_event WHERE quoteId = ? ORDER BY createdAt DESC, id DESC LIMIT 50`, [quoteId]);
        return q;
    }
    async getQuoteByToken(token) {
        if (!/^[a-f0-9]{48}$/.test(token))
            return null;
        const [q] = await this.db.query(`SELECT * FROM quotation WHERE token = ? LIMIT 1`, [token]).catch(() => []);
        if (!q)
            return null;
        q.pricesIncludeTax = (0, pricing_1.isInclusive)(q);
        q.lines = await this.db.query(`SELECT * FROM quotation_line WHERE quoteId = ? ORDER BY position`, [q.id]);
        return q;
    }
    async listQuotes(channelId, opts) {
        const where = [];
        const params = [];
        if (channelId) {
            where.push('channelId = ?');
            params.push(channelId);
        }
        if (opts.status && opts.status !== 'all') {
            where.push('status = ?');
            params.push(opts.status);
        }
        if (opts.search) {
            where.push('(reference LIKE ? OR customerName LIKE ? OR customerEmail LIKE ? OR customerCompany LIKE ? OR poNumber LIKE ?)');
            const like = `%${opts.search.slice(0, 100)}%`;
            params.push(like, like, like, like, like);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const perPage = Math.min(100, Math.max(5, Number(opts.perPage) || 25));
        const page = Math.max(1, Number(opts.page) || 1);
        const [count] = await this.db.query(`SELECT COUNT(*) AS n FROM quotation ${whereSql}`, params);
        const items = await this.db.query(`SELECT id, channelId, reference, status, customerName, customerEmail, customerCompany, poNumber, totalPence, currency,
                    validUntil, sentAt, viewedAt, respondedAt, convertedOrderId, createdAt, updatedAt
             FROM quotation ${whereSql} ORDER BY id DESC LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`, params);
        return { items, totalItems: Number((count === null || count === void 0 ? void 0 : count.n) || 0), page, perPage };
    }
    /**
     * Add an entry to the quote's activity trail, then tell the listeners
     * (webhooks, pay links) and publish a {@link QuotationEvent} on the
     * EventBus for the types subscribers care about.
     */
    async logEvent(quoteId, type, detail, actor = '') {
        const res = await this.db.query(`INSERT INTO quotation_event (quoteId, type, detail, actor, createdAt) VALUES (?, ?, ?, ?, NOW())`, [quoteId, type.slice(0, 24), detail.slice(0, 1000), actor.slice(0, 190)], { needInsertId: true }).catch(() => null);
        const id = Number((res === null || res === void 0 ? void 0 : res.insertId) || 0);
        for (const fn of this.trailListeners) {
            try {
                fn({ id, quoteId, type, detail, actor });
            }
            catch (e) {
                core_1.Logger.warn(`trail listener failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx);
            }
        }
        if (events_1.PUBLISHED_EVENT_TYPES.has(type))
            void this.publishEvent(quoteId, type, detail, actor);
    }
    /** Publish a QuotationEvent (never throws; subscribers run after this request's work). */
    async publishEvent(quoteIdOrQuote, type, detail, actor = '') {
        if (!this.eventBus)
            return;
        try {
            const q = typeof quoteIdOrQuote === 'object' ? quoteIdOrQuote
                : (await this.db.query(`SELECT * FROM quotation WHERE id = ?`, [quoteIdOrQuote]))[0];
            if (!q)
                return;
            // The event carries the lines (with their SKU and part number).
            if (!Array.isArray(q.lines))
                q.lines = await this.db.query(`SELECT * FROM quotation_line WHERE quoteId = ? ORDER BY position`, [q.id]).catch(() => []);
            const ctx = await this.systemCtx(Number(q.channelId) || 1);
            await this.eventBus.publish(new events_1.QuotationEvent(ctx, type, (0, events_1.eventQuote)(q), detail, actor));
        }
        catch (e) {
            core_1.Logger.warn(`could not publish the ${type} quotation event: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx);
        }
    }
    // ── Sending ─────────────────────────────────────────────────────────
    quoteUrl(token) {
        const base = (this.options.publicBaseUrl || '').replace(/\/$/, '');
        return `${base}/quotations/quote/${token}`;
    }
    smtpSettings() {
        if (this.options.smtp)
            return this.options.smtp;
        if (process.env.SMTP_SERVER && process.env.SMTP_USER) {
            return {
                host: process.env.SMTP_SERVER, port: Number(process.env.SMTP_PORT || 587),
                user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD || '',
                from: process.env.SMTP_FROM || process.env.SMTP_USER,
            };
        }
        return null;
    }
    /** One pooled transport per SMTP configuration, with sane timeouts (nodemailer defaults are 2 min / 10 min). */
    transporter(smtp) {
        var _a, _b, _c, _d;
        const key = `${smtp.host}:${smtp.port}:${smtp.user}`;
        if (((_a = this.mailer) === null || _a === void 0 ? void 0 : _a.key) !== key) {
            try {
                (_d = (_c = (_b = this.mailer) === null || _b === void 0 ? void 0 : _b.transport) === null || _c === void 0 ? void 0 : _c.close) === null || _d === void 0 ? void 0 : _d.call(_c);
            }
            catch { /* ignore */ }
            this.mailer = {
                key,
                transport: nodemailer.createTransport({
                    host: smtp.host, port: smtp.port, secure: smtp.port === 465,
                    auth: { user: smtp.user, pass: smtp.pass },
                    pool: true, maxConnections: 2, maxMessages: 100,
                    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 30000,
                }),
            };
        }
        return this.mailer.transport;
    }
    /** sendMail with a hard deadline so a stuck SMTP host cannot hold a request or the cron. */
    sendWithDeadline(transport, message, ms = 30000) {
        let timer;
        return Promise.race([
            transport.sendMail(message).then(() => undefined),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`SMTP send timed out after ${ms / 1000}s`)), ms); }),
        ]).finally(() => clearTimeout(timer));
    }
    /**
     * The quote's validity period in days: as set in the editor, else derived
     * from the stored dates (quotes made before 0.9.0), else the channel default.
     */
    validityDaysOf(q, cfg) {
        let d = Number(q.validityDays || 0);
        if (d < 1 && q.validUntil && q.createdAt)
            d = Math.round((new Date(q.validUntil).getTime() - new Date(q.createdAt).getTime()) / DAY_MS);
        if (d < 1)
            d = Number((cfg === null || cfg === void 0 ? void 0 : cfg.defaultValidityDays) || types_1.DEFAULT_CONFIG.defaultValidityDays);
        return Math.max(1, Math.min(365, Math.floor(d)));
    }
    /**
     * E-mail the quote to the customer and open it for their response. A
     * first send (draft or request) starts the validity period, so the e-mail
     * (and its PDF) carry the new date; a resend keeps the date, and a quote
     * whose date has passed must be extended first. Free.
     */
    async sendQuote(quoteId, actor) {
        const q = await this.getQuote(quoteId);
        if (!q)
            return { ok: false, reason: 'Quote not found' };
        if (!q.customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q.customerEmail))
            return { ok: false, reason: 'The quote has no valid customer email' };
        if (['accepted', 'declined', 'converted', 'cancelled', 'expired'].includes(q.status)) {
            return { ok: false, reason: `A ${q.status} quote cannot be sent` };
        }
        const held = await this.preSend(q, 'send', actor);
        if (held)
            return { ok: false, reason: held };
        const cfg = await this.getConfig(q.channelId);
        const first = q.status === 'draft' || q.status === 'requested';
        const days = this.validityDaysOf(q, cfg);
        if (first) {
            q.validUntil = new Date(Date.now() + days * DAY_MS);
        }
        else if (q.validUntil && new Date(q.validUntil).getTime() <= Date.now()) {
            return { ok: false, reason: `This quote's validity ended on ${new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}. Extend it first, then send it again.` };
        }
        const res = await this.deliverEmail(q, cfg, 'quote');
        if (!res.ok)
            return res;
        if (first) {
            await this.db.query(`UPDATE quotation SET status='sent', sentAt=NOW(), validUntil=DATE_ADD(NOW(), INTERVAL ? DAY), validityDays=?, expiryReminderSentAt=NULL, updatedAt=NOW()
                 WHERE id = ? AND status IN ('draft','requested')`, [days, days, quoteId]);
        }
        else {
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
    async markSent(quoteId, actor) {
        const q = await this.getQuote(quoteId);
        if (!q)
            return { ok: false, reason: 'Quote not found' };
        const held = await this.preSend(q, 'mark_sent', actor);
        if (held)
            return { ok: false, reason: held };
        const cfg = await this.getConfig(q.channelId);
        const days = this.validityDaysOf(q, cfg);
        const res = await this.db.query(`UPDATE quotation SET status='sent', sentAt=NOW(), validUntil=DATE_ADD(NOW(), INTERVAL ? DAY), validityDays=?, expiryReminderSentAt=NULL, updatedAt=NOW()
             WHERE id = ? AND status IN ('draft','requested')`, [days, days, quoteId], { needAffected: true });
        if (Number((res === null || res === void 0 ? void 0 : res.affectedRows) || 0) !== 1) {
            const now = await this.getQuote(quoteId);
            if (now && OPEN_STATUSES.includes(now.status))
                return { ok: false, reason: 'This quote is already marked as sent: the customer can open the link.' };
            if ((now === null || now === void 0 ? void 0 : now.status) === 'expired')
                return { ok: false, reason: 'This quote has expired. Extend it to open it for the customer again.' };
            return { ok: false, reason: `A ${(now === null || now === void 0 ? void 0 : now.status) || 'missing'} quote cannot be marked as sent.` };
        }
        const until = new Date(Date.now() + days * DAY_MS).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        await this.logEvent(quoteId, 'sent', `Marked as sent (shared by the store); valid until ${until}`, actor);
        return { ok: true };
    }
    /** The {{placeholders}} every customer e-mail can use. */
    emailVars(q, cfg, extra = {}) {
        return {
            reference: q.reference,
            customerName: q.customerName || 'there',
            businessName: cfg.businessName || 'our team',
            staffName: q.preparedByName || cfg.businessName || 'our team',
            total: (0, pricing_1.formatMoney)(q.totalPence, q.currency),
            validUntil: q.validUntil ? new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
            quoteUrl: this.quoteUrl(q.token),
            poNumber: String(q.poNumber || ''),
            vatNumber: String(q.customerVatNumber || ''),
            ...extra,
        };
    }
    async deliverEmail(q, cfg, kind, overrideTo, offer) {
        let subject = cfg.emailSubject || types_1.DEFAULT_CONFIG.emailSubject;
        let body = cfg.emailBody || types_1.DEFAULT_CONFIG.emailBody;
        let vars;
        if (kind === 'chaser') {
            subject = `Reminder: quotation {{reference}} from {{businessName}}`;
            body = 'Hi {{customerName}},\n\nJust a gentle reminder: your quotation {{reference}} for {{total}} is waiting for you:\n\n{{quoteUrl}}\n\nIt stays valid until {{validUntil}}. If you have any questions, simply reply to this e-mail.\n\nKind regards,\n{{businessName}}';
        }
        else if (kind === 'expiry') {
            subject = `Your quotation {{reference}} expires soon`;
            body = 'Hi {{customerName}},\n\nA quick reminder: quotation {{reference}} for {{total}} expires on {{validUntil}}.\n\nYou can accept it online here:\n\n{{quoteUrl}}\n\nIf the timing does not work for you, reply and we will extend it.\n\nKind regards,\n{{businessName}}';
        }
        else if (kind === 'expiry-offer') {
            // The last-chance price (premium): `q` already carries the reduced total; `offer` says what it replaced.
            subject = 'Your quotation {{reference}}: {{offerPercent}} off if you accept by {{validUntil}}';
            body = 'Hi {{customerName}},\n\nYour quotation {{reference}} expires on {{validUntil}}. If you accept it by then, the price is {{total}} instead of {{wasTotal}}.\n\n{{quoteUrl}}\n\nIf you have any questions, simply reply to this e-mail.\n\nKind regards,\n{{businessName}}';
            vars = { offerPercent: (0, expiry_offer_1.offerPercentText)(offer === null || offer === void 0 ? void 0 : offer.percent), wasTotal: (0, pricing_1.formatMoney)(Number((offer === null || offer === void 0 ? void 0 : offer.wasPence) || 0), q.currency) };
        }
        return this.emailCustomer(q, cfg, subject, body, { to: overrideTo, test: !!overrideTo, attachPdf: cfg.attachPdf, kind, vars, offer });
    }
    /** Whether quote e-mails can go at all (SMTP from the options or the SMTP_* environment). */
    mailConfigured() { return !!this.smtpSettings(); }
    /**
     * The last-chance price e-mail (premium; sent once by the hourly job): `q` carries the reduced price,
     * `offer` the percentage and the total it replaces. The shared design, with the PDF when the channel
     * attaches it.
     */
    async sendExpiryOfferEmail(q, cfg, offer) {
        return this.deliverEmail(q, cfg, 'expiry-offer', undefined, offer);
    }
    /**
     * One e-mail to the customer (or `to`, for a test), as the member of staff
     * who prepared the quote: their name fronts the From header and replies go
     * straight to them. Templates use {{placeholders}} (see emailVars). The
     * template text sits in the shared e-mail design (emails.ts) with the
     * quote's summary and button; a plain-text part goes with it.
     */
    async emailCustomer(q, cfg, subjectTpl, bodyTpl, opts = {}) {
        const smtp = this.smtpSettings();
        if (!smtp)
            return { ok: false, reason: 'SMTP is not configured (SMTP_SERVER / SMTP_USER env or plugin options)' };
        const url = this.quoteUrl(q.token);
        const vars = this.emailVars(q, cfg, opts.vars);
        const render = (t) => String(t || '').replace(/\{\{(\w+)\}\}/g, (_m, k) => { var _a; return (_a = vars[k]) !== null && _a !== void 0 ? _a : ''; });
        try {
            const transporter = this.transporter(smtp);
            const senderName = q.preparedByName
                ? (cfg.businessName ? `${q.preparedByName} — ${cfg.businessName}` : q.preparedByName)
                : (cfg.businessName || '');
            const mail = (0, emails_1.customerQuoteMail)({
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
                    ? [{ filename: `Quotation-${String(q.reference).replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`, content: (0, pdf_1.renderQuotePdf)(q, cfg, url, { codes: this.partNumberDisplay() }), contentType: 'application/pdf' }]
                    : undefined,
            });
            return { ok: true };
        }
        catch (e) {
            return { ok: false, reason: e.message };
        }
    }
    /** A note to members of staff (approvals), in the compact e-mail design. Never throws. */
    async mailStaff(to, subject, mail) {
        const smtp = this.smtpSettings();
        const list = [...new Set(to.map(t => String(t || '').trim().toLowerCase()).filter(t => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)))].slice(0, 50);
        if (!smtp || !list.length)
            return false;
        const body = typeof mail === 'string' ? { text: mail } : mail;
        try {
            await this.sendWithDeadline(this.transporter(smtp), { from: smtp.from, to: list.join(', '), subject: subject.replace(/[\r\n]+/g, ' '), ...body });
            return true;
        }
        catch (e) {
            core_1.Logger.warn(`staff e-mail failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx);
            return false;
        }
    }
    /** The admin link to one quote, when the admin URL is known. */
    quoteAdminUrl(quoteId) {
        const base = this.adminUrl();
        return base ? `${base}?quote=${quoteId}` : '';
    }
    /** Fire-and-forget notification to the merchant (request, first view, accept/decline). */
    async notifyMerchant(q, cfg, subject, mail) {
        const smtp = this.smtpSettings();
        // The preparing member of staff always hears about it; the channel
        // notify address is copied in when it differs.
        const targets = [...new Set([q.preparedByEmail, cfg.notifyEmail || cfg.replyTo].filter(Boolean))];
        const to = targets.join(', ');
        if (!smtp || !to)
            return;
        try {
            await this.sendWithDeadline(this.transporter(smtp), { from: smtp.from, to, subject: subject.replace(/[\r\n]+/g, ' '), text: mail.text, html: mail.html });
        }
        catch (e) {
            core_1.Logger.warn(`merchant notification failed: ${e.message}`, loggerCtx);
        }
    }
    /** The rows every store notification about a quote shows. */
    quoteRows(q, extra = []) {
        return [
            { label: 'Quotation', value: String(q.reference || ''), mono: true },
            { label: 'Customer', value: [q.customerName, q.customerEmail ? `<${q.customerEmail}>` : ''].filter(Boolean).join(' ') },
            { label: 'Company', value: String(q.customerCompany || '') },
            ...(0, references_1.referenceRows)(q, 'store'),
            { label: 'Total', value: (0, pricing_1.formatMoney)(q.totalPence, q.currency) },
            ...extra,
        ];
    }
    adminButton(q, label = 'Open the quote') {
        const url = this.quoteAdminUrl(Number(q.id));
        return url ? { url, label } : undefined;
    }
    // ── Customer actions ────────────────────────────────────────────────
    async markViewed(token) {
        const q = await this.getQuoteByToken(token);
        if (!q)
            return null;
        if (q.status === 'sent') {
            // Conditional so two parallel first views produce one event and one notification.
            const res = await this.db.query(`UPDATE quotation SET status='viewed', viewedAt=COALESCE(viewedAt, NOW()), updatedAt=NOW() WHERE id = ? AND status='sent'`, [q.id], { needAffected: true });
            q.status = 'viewed';
            if (Number((res === null || res === void 0 ? void 0 : res.affectedRows) || 0) === 1) {
                await this.logEvent(q.id, 'viewed', 'Opened by the customer', q.customerEmail);
                const cfg = await this.getConfig(q.channelId);
                if (cfg.notifyOnView) {
                    void this.notifyMerchant(q, cfg, `Quote ${q.reference} was just opened`, (0, emails_1.staffMail)(cfg, {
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
    async respond(token, action, name, comment, version = '', refs = {}) {
        const q = await this.getQuoteByToken(token);
        if (!q)
            return { ok: false, reason: 'Quote not found' };
        if (!OPEN_STATUSES.includes(q.status))
            return { ok: false, reason: `This quote is ${q.status} and can no longer be responded to` };
        // One clock decides expiry: the database's, the same one the hourly sweep uses.
        const expired = await this.db.query(`UPDATE quotation SET status='expired', updatedAt=NOW() WHERE id = ? AND validUntil IS NOT NULL AND validUntil < NOW() AND status IN ('sent','viewed')`, [q.id], { needAffected: true });
        if (Number((expired === null || expired === void 0 ? void 0 : expired.affectedRows) || 0) === 1) {
            await this.logEvent(q.id, 'expired', 'Response attempted after expiry');
            return { ok: false, reason: 'This quote has expired — contact us and we will refresh it' };
        }
        const cleanName = String(name || '').trim().slice(0, 190);
        const cleanComment = String(comment || '').trim().slice(0, 1000);
        if (action === 'accept' && !cleanName)
            return { ok: false, reason: 'Please type your name to accept — it acts as your signature' };
        if (action === 'accept' && String(version || '') !== (0, quote_version_1.quoteVersion)(q)) {
            return { ok: false, reason: this.changedSinceOpened(q, String(version || '')) };
        }
        const status = action === 'accept' ? 'accepted' : 'declined';
        const po = action === 'accept' ? (0, references_1.cleanPoNumber)(refs.poNumber) : '';
        const vat = action === 'accept' ? (0, references_1.cleanVatNumber)(refs.vatNumber) : '';
        // The total is re-checked in the same statement so an edit landing between the read and this write cannot be accepted unseen.
        const done = await this.db.query(`UPDATE quotation SET status=?, respondedAt=NOW(), acceptedBy=?, responseComment=?,
                poNumber=COALESCE(?, poNumber), customerVatNumber=COALESCE(?, customerVatNumber), updatedAt=NOW()
             WHERE id = ? AND status IN ('sent','viewed') AND totalPence = ?`, [status, action === 'accept' ? cleanName : '', cleanComment, (0, references_1.orNull)(po), (0, references_1.orNull)(vat), q.id, Number(q.totalPence)], { needAffected: true });
        if (Number((done === null || done === void 0 ? void 0 : done.affectedRows) || 0) !== 1) {
            const now = await this.getQuote(q.id);
            // Still open: its price moved between the read above and this write (a staff edit, or the last-chance
            // price landing just then). The page shows the current version for the customer to look at again.
            if (now && OPEN_STATUSES.includes(now.status)) {
                return { ok: false, reason: action === 'accept' ? this.changedSinceOpened(now, String(version || ''))
                        : 'This quotation changed just now — please look at the current version below.' };
            }
            return { ok: false, reason: `This quote is ${(now === null || now === void 0 ? void 0 : now.status) || 'no longer open'} and can no longer be responded to` };
        }
        const answered = { ...q, poNumber: po || q.poNumber || '', customerVatNumber: vat || q.customerVatNumber || '' };
        const given = (0, references_1.describeReferenceChange)(q, answered);
        await this.logEvent(q.id, status, action === 'accept'
            ? `Accepted by "${cleanName}"${cleanComment ? ` — ${cleanComment}` : ''}${given ? ` (${given})` : ''}`
            : `Declined${cleanComment ? ` — ${cleanComment}` : ''}`, q.customerEmail);
        const cfg = await this.getConfig(q.channelId);
        void this.notifyMerchant(q, cfg, `Quote ${q.reference} ${status} — ${(0, pricing_1.formatMoney)(q.totalPence, q.currency)}`, (0, emails_1.staffMail)(cfg, {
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
    changedSinceOpened(q, version) {
        const before = (0, expiry_offer_1.preOfferQuote)(q);
        if (before && version && version === (0, quote_version_1.quoteVersion)(before)) {
            const until = q.validUntil ? new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
            return `The price of this quotation has come down since you opened it: it is now ${(0, pricing_1.formatMoney)(Number(q.totalPence), q.currency)} `
                + `instead of ${(0, pricing_1.formatMoney)(Number(q.preOfferTotalPence), q.currency)}${until ? ` if you accept by ${until}` : ''}. Please check it below and accept again.`;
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
    async convertToDraftOrder(ctx, quoteId, actor, opts = {}) {
        var _a;
        const q = await this.getQuote(quoteId);
        if (!q)
            return { ok: false, reason: 'Quote not found' };
        if (q.status !== 'accepted')
            return { ok: false, reason: 'Only accepted quotes can be converted' };
        // The order belongs to the quote's channel and currency, not to whichever channel the admin has open.
        const channel = await this.channelService.findOne(ctx, q.channelId).catch(() => undefined);
        if (!channel)
            return { ok: false, reason: `The quote's channel (${q.channelId}) no longer exists` };
        const currency = String(q.currency || channel.defaultCurrencyCode).toUpperCase();
        const currencies = ((_a = channel.availableCurrencyCodes) === null || _a === void 0 ? void 0 : _a.length) ? channel.availableCurrencyCodes : [channel.defaultCurrencyCode];
        if (currency !== channel.defaultCurrencyCode && !currencies.includes(currency)) {
            return { ok: false, reason: `Channel ${channel.code} does not sell in ${currency} — change the quote's currency or the channel's currencies first` };
        }
        const octx = String(ctx.channelId) === String(channel.id) && ctx.currencyCode === currency ? ctx : new core_1.RequestContext({
            req: ctx.req, apiType: ctx.apiType, channel, session: ctx.session, languageCode: ctx.languageCode,
            currencyCode: currency, isAuthorized: ctx.isAuthorized, authorizedAsOwnerOnly: ctx.authorizedAsOwnerOnly,
        });
        // The pay link on acceptance converts on the customer's click: no administrator, no permission to check.
        if (!opts.system && !octx.userHasPermissions([core_1.Permission.CreateOrder])) {
            return { ok: false, reason: `You need the CreateOrder permission on channel ${channel.code} to convert this quote` };
        }
        // Claim the quote before creating anything, so a double click or a retried request cannot make two draft orders.
        const claim = await this.db.query(`UPDATE quotation SET status='converted', updatedAt=NOW() WHERE id = ? AND status='accepted'`, [quoteId], { needAffected: true });
        if (Number((claim === null || claim === void 0 ? void 0 : claim.affectedRows) || 0) !== 1)
            return { ok: false, reason: 'This quote is already being converted' };
        const revert = () => this.db.query(`UPDATE quotation SET status='accepted', updatedAt=NOW() WHERE id = ? AND status='converted' AND convertedOrderId IS NULL`, [quoteId]).catch(() => undefined);
        try {
            const draft = await this.orderService.createDraft(octx);
            for (const line of q.lines) {
                if (!line.productVariantId)
                    continue;
                const result = await this.orderService.addItemToOrder(octx, draft.id, line.productVariantId, line.quantity);
                if (result === null || result === void 0 ? void 0 : result.errorCode) {
                    await revert();
                    return { ok: false, reason: `Could not add "${line.description}": ${result.message || result.errorCode}` };
                }
            }
            const fresh = await this.orderService.findOne(octx, draft.id);
            const surcharge = (0, quote_total_1.quoteSurchargeFor)(q, { net: Number((fresh === null || fresh === void 0 ? void 0 : fresh.total) || 0), gross: Number((fresh === null || fresh === void 0 ? void 0 : fresh.totalWithTax) || 0) });
            if (surcharge) {
                await this.orderService.addSurchargeToOrder(octx, draft.id, {
                    description: `Quotation ${q.reference} pricing`,
                    listPrice: surcharge.listPrice,
                    listPriceIncludesTax: true,
                    sku: q.reference,
                    taxLines: surcharge.taxLines,
                });
            }
            await this.attachCustomer(octx, Number(draft.id), q);
            await this.carryReferences(octx, Number(draft.id), q);
            await this.db.query(`UPDATE quotation SET convertedOrderId=?, updatedAt=NOW() WHERE id = ?`, [draft.id, quoteId]);
            await this.logEvent(quoteId, 'converted', `Draft order ${(fresh === null || fresh === void 0 ? void 0 : fresh.code) || draft.id} created`, actor);
            return { ok: true, orderId: Number(draft.id), orderCode: fresh === null || fresh === void 0 ? void 0 : fresh.code };
        }
        catch (e) {
            await revert();
            core_1.Logger.error(`convert failed for quote ${quoteId}: ${e.message}`, loggerCtx);
            return { ok: false, reason: e.message };
        }
    }
    /**
     * Put the quote's customer on the draft order: the linked account, else an
     * existing customer with the quote's e-mail address (never renamed), else
     * a new guest customer. Best effort: a failure leaves the draft without a
     * customer, as before, for the admin to set.
     */
    async attachCustomer(ctx, orderId, q) {
        try {
            const repo = this.connection.getRepository(ctx, core_1.Customer);
            let customer = null;
            if (q.customerId)
                customer = await repo.findOne({ where: { id: q.customerId } });
            const email = String(q.customerEmail || '').trim().toLowerCase();
            if (!customer && email)
                customer = await repo.findOne({ where: { emailAddress: email } });
            if (!customer && email && this.customerService) {
                const parts = String(q.customerName || '').trim().split(/\s+/);
                const created = await this.customerService.createOrUpdate(ctx, {
                    emailAddress: email, firstName: parts[0] || '', lastName: parts.slice(1).join(' ') || '',
                    phoneNumber: q.customerPhone || undefined,
                }, false);
                if (created && !created.errorCode)
                    customer = created;
            }
            if ((customer === null || customer === void 0 ? void 0 : customer.id) && !customer.deletedAt)
                await this.orderService.addCustomerToOrder(ctx, orderId, customer);
        }
        catch (e) {
            core_1.Logger.warn(`could not put the customer of quote ${q.reference} on its draft order: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx);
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
    async carryReferences(ctx, orderId, q) {
        var _a;
        const po = (0, references_1.cleanPoNumber)(q.poNumber);
        const vat = (0, references_1.cleanVatNumber)(q.customerVatNumber);
        if (!po && !vat)
            return;
        const fields = (0, references_1.orderReferenceFields)((_a = this.configService) === null || _a === void 0 ? void 0 : _a.customFields);
        try {
            if (po && fields.poNumber)
                await this.orderService.updateCustomFields(ctx, orderId, { poNumber: po });
            if (vat && fields.vat) {
                // Vendure's setBillingAddress needs a whole address (country included); a draft has none yet,
                // so the VAT number goes onto the stored billing address as it is, keeping anything already there.
                const repo = this.connection.getRepository(ctx, core_1.Order);
                const order = await repo.findOne({ where: { id: orderId } });
                const billing = (order === null || order === void 0 ? void 0 : order.billingAddress) && typeof order.billingAddress === 'object' ? order.billingAddress : {};
                await repo.update(orderId, { billingAddress: { ...billing, customFields: { ...(billing.customFields || {}), vat } } });
            }
        }
        catch (e) {
            core_1.Logger.warn(`could not put the PO / VAT number of quote ${q.reference} on its draft order: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx);
        }
        try {
            await this.orderService.addNoteToOrder(ctx, { id: orderId, note: (0, references_1.referencesNote)({ ...q, poNumber: po, customerVatNumber: vat }, fields), isPublic: false });
        }
        catch (e) {
            core_1.Logger.warn(`could not note the PO / VAT number of quote ${q.reference} on its draft order: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx);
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
    async keepQuotedTotal(ctx, order) {
        if (!(order === null || order === void 0 ? void 0 : order.id))
            return 'not-a-quote';
        const [row] = await this.db.query(`SELECT id FROM quotation WHERE convertedOrderId = ? ORDER BY id DESC LIMIT 1`, [order.id]).catch(() => []);
        if (!(row === null || row === void 0 ? void 0 : row.id))
            return 'not-a-quote';
        const q = await this.getQuote(Number(row.id));
        if (!q)
            return 'not-a-quote';
        const wantGross = Number(q.totalPence);
        const wantNet = Number(q.subTotalPence) - Number(q.discountPence);
        // Vendure derives each line's net from its gross price, so on a VAT-inclusive quote the order's
        // net can differ from the quote's by rounding (a penny per line) while the total is exact.
        const netSlack = (0, pricing_1.isInclusive)(q) ? (q.lines || []).length : 0;
        if (Number(order.subTotalWithTax) === wantGross && Math.abs(Number(order.subTotal) - wantNet) <= netSlack)
            return 'unchanged';
        if (!(0, quote_total_1.orderLinesMatchQuote)(order.lines || [], q.lines || [])) {
            core_1.Logger.info(`Order ${order.code} (quote ${q.reference}) no longer holds the quoted lines; its total follows the catalogue`, loggerCtx);
            return 'lines-changed';
        }
        const existing = (order.surcharges || []).find(s => s.sku === q.reference);
        const base = {
            net: Number(order.subTotal) - (existing ? existing.price : 0),
            gross: Number(order.subTotalWithTax) - (existing ? existing.priceWithTax : 0),
        };
        const next = (0, quote_total_1.quoteSurchargeFor)(q, base);
        const repo = this.connection.getRepository(ctx, core_1.Surcharge);
        if (existing) {
            await repo.remove(existing);
            order.surcharges = order.surcharges.filter(s => s !== existing);
        }
        if (next) {
            const created = await repo.save(new core_1.Surcharge({
                description: `Quotation ${q.reference} pricing`,
                listPrice: next.listPrice,
                listPriceIncludesTax: true,
                sku: q.reference,
                taxLines: next.taxLines,
                order,
            }));
            order.surcharges = [...(order.surcharges || []), created];
        }
        await this.orderService.applyPriceAdjustments(ctx, order);
        const before = base.gross + (existing ? existing.priceWithTax : 0);
        await this.logEvent(Number(q.id), 'repriced', `Order ${order.code}: catalogue total moved at checkout (${before} -> ${base.gross + (next ? next.listPrice : 0)} incl. surcharge); quote surcharge re-balanced to keep ${wantGross}`, 'system');
        core_1.Logger.info(`Order ${order.code} kept at the quoted total of quote ${q.reference}`, loggerCtx);
        return 'repriced';
    }
    /** Sliding-window throttle for the public request endpoint. */
    requestAllowed(clientKey) {
        const now = Date.now();
        const hits = (this.requestHits.get(clientKey) || []).filter(t => now - t < 3600000);
        if (hits.length >= REQUESTS_PER_HOUR) {
            this.requestHits.set(clientKey, hits);
            return false;
        }
        hits.push(now);
        this.requestHits.set(clientKey, hits);
        if (this.requestHits.size > 5000) {
            // Evict idle keys first; never wipe live counters (that let a flood reset everyone).
            for (const [k, v] of this.requestHits)
                if (!v.length || now - v[v.length - 1] > 3600000)
                    this.requestHits.delete(k);
            if (this.requestHits.size > 5000) {
                for (const k of Array.from(this.requestHits.keys()).slice(0, this.requestHits.size - 4000))
                    if (k !== clientKey)
                        this.requestHits.delete(k);
            }
        }
        return true;
    }
    /** Resolve a storefront channel token (or nothing) to a channel id. */
    async channelIdForToken(token) {
        try {
            const ch = token
                ? await this.channelService.getChannelFromToken(token)
                : await this.channelService.getDefaultChannel();
            return Number(ch === null || ch === void 0 ? void 0 : ch.id) || 1;
        }
        catch {
            const ch = await this.channelService.getDefaultChannel().catch(() => null);
            return Number(ch === null || ch === void 0 ? void 0 : ch.id) || 1;
        }
    }
    /** Live catalogue lookup for requested lines (by variant id or SKU). */
    async priceRequestedLines(channelId, lines, lang = 'en') {
        const ids = [...new Set(lines.map(l => Number(l.productVariantId)).filter(n => Number.isInteger(n) && n > 0))];
        const skus = [...new Set(lines.map(l => String(l.sku || '').trim().slice(0, 64)).filter(Boolean))];
        let rows = [];
        if (ids.length || skus.length) {
            const conds = [];
            const params = [lang, channelId];
            if (ids.length) {
                conds.push(`pv.id IN (${ids.map(() => '?').join(',')})`);
                params.push(...ids);
            }
            if (skus.length) {
                conds.push(`pv.sku IN (${skus.map(() => '?').join(',')})`);
                params.push(...skus);
            }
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
                 WHERE pv.\`deletedAt\` IS NULL AND pv.enabled IS TRUE AND (${conds.join(' OR ')})`, params).catch((e) => { core_1.Logger.warn(`request pricing lookup failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx); return []; });
        }
        const byId = new Map();
        const bySku = new Map();
        for (const r of rows) {
            if (!byId.has(Number(r.productVariantId)))
                byId.set(Number(r.productVariantId), r);
            if (r.sku && !bySku.has(String(r.sku)))
                bySku.set(String(r.sku), r);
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
    async recentRequestsFor(email) {
        const [row] = await this.db.query(`SELECT COUNT(*) AS n FROM quotation WHERE customerEmail = ? AND requestedAt IS NOT NULL AND requestedAt > DATE_SUB(NOW(), INTERVAL 1 HOUR)`, [email]).catch(() => [{ n: 0 }]);
        return Number((row === null || row === void 0 ? void 0 : row.n) || 0);
    }
    /**
     * `customerId` is the signed-in storefront customer, when the request
     * carried a shop session: the request is then linked to that account (and
     * shows under "My quotes"). Guest requests are never linked by e-mail.
     */
    async createRequest(channelId, input, clientKey, customerId = null, clientIp = null) {
        var _a;
        const cfg = await this.getConfig(channelId);
        if (!cfg.acceptRequests)
            return { ok: false, reason: 'Quote requests are not accepted on this channel' };
        if (input.website)
            return { ok: true, reference: '' };
        const email = String(input.email || '').trim().toLowerCase().slice(0, 190);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
            return { ok: false, reason: 'Please enter a valid email address' };
        if (!this.requestAllowed(clientKey || email) || !this.requestAllowed(`email:${email}`))
            return { ok: false, reason: 'Too many requests — please try again later' };
        if (await this.recentRequestsFor(email) >= REQUESTS_PER_EMAIL_PER_HOUR)
            return { ok: false, reason: 'Too many requests — please try again later' };
        const message = String(input.message || '').trim().slice(0, 2000);
        const source = String(input.source || 'storefront').trim().slice(0, 64);
        const rawLines = Array.isArray(input.lines) ? input.lines.slice(0, 50) : [];
        let lines = await this.priceRequestedLines(channelId, rawLines.filter(l => l && (l.productVariantId || l.sku || l.description)));
        if (!lines.length) {
            if (!message)
                return { ok: false, reason: 'Tell us what you need a quote for' };
            lines = [{ productVariantId: null, sku: '', description: `Customer enquiry — see request: ${message.slice(0, 120)}`, quantity: 1, unitPricePence: 0 }];
        }
        // Priced the way the channel prices them: catalogue prices include VAT when the channel says so,
        // and the VAT rate is the catalogue lines' own rate rather than the quote default.
        const tax = await this.channelTax(channelId);
        const rated = (0, pricing_1.requestVatRate)(lines, cfg.defaultVatRate);
        const q = await this.createQuote(channelId, {
            pricesIncludeTax: tax.pricesIncludeTax,
            vatRate: rated.rate,
            customerId: customerId || null,
            customerName: String(input.name || '').trim().slice(0, 190) || email,
            customerEmail: email,
            customerCompany: String(input.company || '').trim().slice(0, 190),
            customerPhone: String(input.phone || '').trim().slice(0, 64),
            poNumber: (0, references_1.cleanPoNumber)(input.poNumber),
            customerVatNumber: (0, references_1.cleanVatNumber)(input.vatNumber),
            lines,
        }, `customer:${email}`);
        await this.db.query(`UPDATE quotation SET status='requested', requestMessage=?, requestSource=?, requestIp=?, requestedAt=NOW(), updatedAt=NOW() WHERE id = ?`, [message, source, String(clientIp || '').slice(0, 64), q.id]);
        await this.logEvent(q.id, 'requested', `Requested by the customer via ${source}${message ? ` — "${message.slice(0, 200)}"` : ''}`, email);
        if (rated.mixed) {
            await this.logEvent(q.id, 'comment', `The requested items carry different VAT rates (${rated.rates.join('%, ')}%); the quote uses ${rated.rate}% for all of them — check the VAT before sending`, 'system');
        }
        // The stored lines: catalogue lines carry their part numbers by now. Staff see the SKU and the part number.
        const stored = ((_a = q.lines) === null || _a === void 0 ? void 0 : _a.length) ? q.lines : lines;
        const display = this.partNumberDisplay();
        const summary = stored.map(l => {
            const codes = (0, part_numbers_1.staffLineCodes)(l, display);
            return `${l.quantity} × ${l.description}${codes ? ` (${codes})` : ''}${Number(l.unitPricePence) ? ` @ ${(0, pricing_1.formatMoney)(Number(l.unitPricePence), q.currency)}` : ''}`;
        }).join('\n');
        const indicative = lines.some(l => l.unitPricePence > 0) ? ` — indicative ${(0, pricing_1.formatMoney)(q.totalPence, q.currency)} at list` : '';
        void this.notifyMerchant(q, cfg, `New quote request ${q.reference} from ${q.customerCompany || q.customerName}`, (0, emails_1.staffMail)(cfg, {
            heading: `New quote request ${q.reference}`,
            intro: `${q.customerName || email} asked for a quote via ${source}${indicative}.`,
            rows: [
                { label: 'Reference', value: String(q.reference || ''), mono: true },
                { label: 'Name', value: String(q.customerName || '') },
                { label: 'E-mail', value: email },
                { label: 'Company', value: String(q.customerCompany || '') },
                { label: 'Phone', value: String(q.customerPhone || '') },
                ...(0, references_1.referenceRows)(q, 'store'),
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
            ...catalogueLines.map(l => `${l.quantity} × ${l.description}${String(l.partNumber || '').trim() ? ` (${(0, part_numbers_1.customerLineCode)({ partNumber: l.partNumber }, display)})` : ''}`),
            ...(others ? [`${others} further item${others === 1 ? '' : 's'} for us to price`] : []),
        ].join('\n');
        void this.sendRequestAck(q, cfg, ackSummary).catch((e) => core_1.Logger.warn(`request acknowledgement failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx));
        return { ok: true, reference: q.reference };
    }
    /** One acknowledgement per recipient per day (in memory, and across restarts/processes via the event log) and a per-process hourly cap. */
    async ackAllowed(email) {
        const now = Date.now();
        const last = this.ackSentAt.get(email);
        if (last && now - last < DAY_MS)
            return false;
        const hour = Math.floor(now / 3600000);
        if (this.ackHour.hour !== hour)
            this.ackHour = { hour, n: 0 };
        if (this.ackHour.n >= ACKS_PER_HOUR)
            return false;
        // Reserve before the first await so concurrent requests for one address cannot both pass.
        this.ackSentAt.set(email, now);
        this.ackHour.n++;
        if (this.ackSentAt.size > 5000)
            for (const [k, t] of this.ackSentAt)
                if (now - t >= DAY_MS)
                    this.ackSentAt.delete(k);
        const [row] = await this.db.query(`SELECT COUNT(*) AS n FROM quotation_event e JOIN quotation q ON q.id = e.quoteId
             WHERE q.customerEmail = ? AND e.type = 'ack' AND e.createdAt > DATE_SUB(NOW(), INTERVAL 1 DAY)`, [email]).catch(() => [{ n: 0 }]);
        return Number((row === null || row === void 0 ? void 0 : row.n) || 0) === 0;
    }
    /** Best-effort acknowledgement to the customer (never fails the request). */
    async sendRequestAck(q, cfg, summary) {
        const smtp = this.smtpSettings();
        if (!smtp || !cfg.requestAckBody)
            return;
        const to = String(q.customerEmail || '').toLowerCase();
        if (!to || !(await this.ackAllowed(to)))
            return;
        const vars = {
            // Not the requester-supplied name: anyone can post any name for any address.
            customerName: 'there', reference: q.reference, businessName: cfg.businessName || '', summary,
        };
        const mail = (0, emails_1.requestAckMail)(q, cfg, String(cfg.requestAckBody).replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k) => { var _a; return (_a = vars[k]) !== null && _a !== void 0 ? _a : ''; }));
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
        }
        catch (e) {
            core_1.Logger.warn(`request acknowledgement failed: ${e.message}`, loggerCtx);
        }
    }
    async catalogueSource(channelId, lang) {
        const key = `${channelId}:${lang}`;
        const hit = this.catalogueSources.get(key);
        if (hit && Date.now() - hit.at < 60000)
            return hit.pick;
        // Missing table (no default search plugin) or any other failure → live variant tables.
        const langs = await this.db.query(`SELECT DISTINCT \`languageCode\` AS languageCode FROM search_index_item WHERE \`channelId\` = ? AND \`languageCode\` IN (?, 'en')`, [channelId, lang]).catch(() => []);
        const pick = (0, catalogue_search_1.pickCatalogueSource)(langs, lang);
        if (this.catalogueSources.size > 200)
            this.catalogueSources.clear();
        this.catalogueSources.set(key, { at: Date.now(), pick });
        return pick;
    }
    /** Catalogue search for the editor; each row carries the variant's part number ('' when none, or when part numbers are off). */
    async searchVariants(channelId, term, lang = 'en') {
        const rows = await this.searchVariantRows(channelId, term, lang);
        const parts = await this.catalogueParts(rows.map(r => r.productVariantId), channelId);
        return rows.map(r => ({ ...r, partNumber: parts.get(Number(r.productVariantId)) || '' }));
    }
    async searchVariantRows(channelId, term, lang = 'en') {
        const t = String(term || '').slice(0, 80);
        const pick = await this.catalogueSource(channelId, lang);
        // SKU matches by prefix so the index can help; names still match anywhere.
        if (pick.source === 'index') {
            // The search index already carries the translated variant name per channel and language, so no
            // translation joins; the variant row is still checked so a stale index cannot offer a deleted or
            // disabled variant, and the price comes from the same channel price row as the fallback query.
            const rows = await this.db.query(`SELECT si.\`productVariantId\` AS productVariantId, si.sku, si.\`productVariantName\` AS name, pvp.price AS pricePence
                 FROM search_index_item si
                 JOIN product_variant pv ON pv.id = si.\`productVariantId\` AND pv.\`deletedAt\` IS NULL AND pv.enabled IS TRUE
                 JOIN product_variant_price pvp ON pvp.\`variantId\` = si.\`productVariantId\` AND pvp.\`channelId\` = si.\`channelId\`
                 WHERE si.\`channelId\` = ? AND si.\`languageCode\` = ? AND si.enabled IS TRUE
                   AND (si.\`productVariantName\` LIKE ? OR si.sku LIKE ?)
                 ORDER BY name ASC LIMIT 20`, [channelId, pick.languageCode, `%${t}%`, `${t}%`]).catch((e) => { core_1.Logger.warn(`variant search (index) failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx); return null; });
            if (rows)
                return rows;
        }
        return this.db.query(`SELECT pv.id AS productVariantId, pv.sku, COALESCE(pvt.name, pvt_en.name) AS name, pvp.price AS pricePence
             FROM product_variant pv
             LEFT JOIN product_variant_translation pvt ON pvt.\`baseId\` = pv.id AND pvt.\`languageCode\` = ?
             LEFT JOIN product_variant_translation pvt_en ON pvt_en.\`baseId\` = pv.id AND pvt_en.\`languageCode\` = 'en'
             JOIN product_variant_price pvp ON pvp.\`variantId\` = pv.id AND pvp.\`channelId\` = ?
             WHERE pv.\`deletedAt\` IS NULL AND pv.enabled IS TRUE AND (COALESCE(pvt.name, pvt_en.name) LIKE ? OR pv.sku LIKE ?)
             ORDER BY name ASC LIMIT 20`, [lang, channelId, `%${t}%`, `${t}%`]).catch((e) => { core_1.Logger.warn(`variant search failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx); return []; });
    }
    /** Administrators for the "send as" picker. */
    async searchStaff(term) {
        const like = `%${String(term || '').slice(0, 80)}%`;
        return this.db.query(`SELECT a.\`firstName\` AS firstName, a.\`lastName\` AS lastName, a.\`emailAddress\` AS emailAddress, u.id AS userId
             FROM administrator a JOIN \`user\` u ON u.id = a.\`userId\`
             WHERE a.\`deletedAt\` IS NULL AND (a.\`firstName\` LIKE ? OR a.\`lastName\` LIKE ? OR a.\`emailAddress\` LIKE ?)
             ORDER BY a.\`firstName\` ASC LIMIT 20`, [like, like, like]).catch(() => []);
    }
    /** The signed-in administrator, for defaulting the "send as" picker. */
    async staffForUser(userId) {
        const [row] = await this.db.query(`SELECT a.\`firstName\` AS firstName, a.\`lastName\` AS lastName, a.\`emailAddress\` AS emailAddress FROM administrator a WHERE a.\`userId\` = ? AND a.\`deletedAt\` IS NULL LIMIT 1`, [userId]).catch(() => []);
        if (!row)
            return null;
        return { name: [row.firstName, row.lastName].filter(Boolean).join(' '), email: row.emailAddress };
    }
    /** Existing Vendure customers for the editor's customer picker. */
    async searchCustomers(term, channelId = null) {
        const like = `%${String(term || '').slice(0, 80)}%`;
        const inChannel = channelId ? ' AND id IN (SELECT `customerId` FROM customer_channels_channel WHERE `channelId` = ?)' : '';
        return this.db.query(`SELECT id AS customerId, \`firstName\` AS firstName, \`lastName\` AS lastName, \`emailAddress\` AS emailAddress, \`phoneNumber\` AS phoneNumber,
                    (SELECT company FROM address WHERE \`customerId\` = customer.id AND company <> '' LIMIT 1) AS company
             FROM customer
             WHERE \`deletedAt\` IS NULL AND (\`firstName\` LIKE ? OR \`lastName\` LIKE ? OR \`emailAddress\` LIKE ?)${inChannel}
             ORDER BY \`lastName\` ASC LIMIT 20`, channelId ? [like, like, like, channelId] : [like, like, like]).catch(() => []);
    }
    /** Send the real quote email to a staff address instead of the customer. The quote does not change. Free. */
    async testSend(quoteId, to) {
        const q = await this.getQuote(quoteId);
        if (!q)
            return { ok: false, reason: 'Quote not found' };
        const held = await this.preSend(q, 'test', to);
        if (held)
            return { ok: false, reason: held };
        const cfg = await this.getConfig(q.channelId);
        return this.deliverEmail(q, cfg, 'quote', to);
    }
    /**
     * The customer quote page exactly as the customer would see it, for staff:
     * it does not count as an opening and its accept form is switched off.
     */
    async staffPreviewHtml(quoteId) {
        const q = await this.getQuote(quoteId);
        if (!q)
            return null;
        const cfg = await this.getConfig(q.channelId);
        if (q.status === 'draft' || q.status === 'requested') {
            // Not sent yet: show the dates the customer will get when it goes out now.
            q.validUntil = new Date(Date.now() + this.validityDaysOf(q, cfg) * DAY_MS);
            q.status = 'sent';
        }
        return (0, templates_1.renderQuotePage)(q, cfg, { preview: true, extra: await this.pageExtras(q), codes: this.partNumberDisplay() });
    }
    async pageExtras(q) {
        const base = this.pageExtrasProvider ? await this.pageExtrasProvider(q).catch(() => ({})) : {};
        return { ...base, pdfUrl: q.token ? `${this.quoteUrl(q.token)}/pdf` : undefined };
    }
    /**
     * The quote as a PDF (free). The "accept online" line is printed while the
     * customer can still respond. Drafts render with the dates they would get
     * if sent now.
     */
    async quotePdf(quoteId, token) {
        const q = quoteId ? await this.getQuote(quoteId) : token ? await this.getQuoteByToken(token) : null;
        if (!q)
            return null;
        const cfg = await this.getConfig(q.channelId);
        if (q.status === 'draft' || q.status === 'requested')
            q.validUntil = new Date(Date.now() + this.validityDaysOf(q, cfg) * DAY_MS);
        const extras = this.pageExtrasProvider ? await this.pageExtrasProvider(q).catch(() => ({})) : {};
        const acceptUrl = OPEN_STATUSES.includes(q.status) ? this.quoteUrl(q.token) : null;
        return {
            filename: `Quotation-${String(q.reference).replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`,
            pdf: (0, pdf_1.renderQuotePdf)(q, cfg, acceptUrl, { depositText: extras === null || extras === void 0 ? void 0 : extras.depositText, codes: this.partNumberDisplay() }),
        };
    }
    // ── "My quotes" for signed-in customers ─────────────────────────────
    /** The customer id behind a storefront session's user, or null. */
    async customerIdForUser(userId) {
        if (!userId)
            return null;
        const [row] = await this.db.query(`SELECT id FROM customer WHERE \`userId\` = ? AND \`deletedAt\` IS NULL LIMIT 1`, [Number(userId)]).catch(() => []);
        return (row === null || row === void 0 ? void 0 : row.id) ? Number(row.id) : null;
    }
    /**
     * Quotes linked to one customer account (customerId), never matched by
     * e-mail: each row carries the quote's secret link. Drafts are the store's
     * work in progress and never shown; requests show as "awaiting price".
     */
    async quotesForCustomer(customerId, channelId) {
        if (!customerId)
            return [];
        const params = [customerId];
        let chan = '';
        if (channelId) {
            chan = ' AND channelId = ?';
            params.push(channelId);
        }
        const rows = await this.db.query(`SELECT id, channelId, reference, status, token, currency, totalPence, validUntil, sentAt, createdAt, respondedAt, paidAt, payUrl, convertedOrderId, poNumber
             FROM quotation WHERE customerId = ?${chan} AND status <> 'draft' ORDER BY id DESC LIMIT 100`, params);
        // The lines of the quotes the customer can open, with the code a customer may see (never the SKU under hideSku).
        const display = this.partNumberDisplay();
        const openIds = rows.filter((r) => r.status !== 'requested').map((r) => Number(r.id));
        const lineRows = openIds.length ? await this.db.query(`SELECT quoteId, description, quantity, sku, partNumber FROM quotation_line WHERE quoteId IN (${openIds.map(() => '?').join(',')}) ORDER BY quoteId, position`, openIds).catch(() => []) : [];
        const linesOf = new Map();
        for (const l of lineRows) {
            const list = linesOf.get(Number(l.quoteId)) || [];
            list.push({
                description: String(l.description || ''), quantity: Number(l.quantity),
                partNumber: String(l.partNumber || ''), code: (0, part_numbers_1.customerLineCode)(l, display),
            });
            linesOf.set(Number(l.quoteId), list);
        }
        const out = [];
        for (const r of rows) {
            const extras = this.pageExtrasProvider ? await this.pageExtrasProvider(r).catch(() => ({})) : {};
            const visible = r.status !== 'requested';
            out.push({
                id: Number(r.id), reference: r.reference, status: r.status,
                statusLabel: r.paidAt || (extras === null || extras === void 0 ? void 0 : extras.paid) ? 'Paid' : r.status === 'requested' ? 'Awaiting price' : r.status,
                date: r.sentAt || r.createdAt,
                validUntil: r.status === 'requested' ? null : r.validUntil,
                totalPence: r.status === 'requested' ? null : Number(r.totalPence), currency: r.currency,
                url: visible ? this.quoteUrl(r.token) : null,
                pdfUrl: visible ? `${this.quoteUrl(r.token)}/pdf` : null,
                payUrl: !r.paidAt && (extras === null || extras === void 0 ? void 0 : extras.payUrl) ? extras.payUrl : null,
                paid: !!(r.paidAt || (extras === null || extras === void 0 ? void 0 : extras.paid)),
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
    async previewEmail(quoteId) {
        const q = await this.getQuote(quoteId);
        if (!q)
            return { ok: false, reason: 'Quote not found' };
        const cfg = await this.getConfig(q.channelId);
        const url = this.quoteUrl(q.token);
        const vars = {
            reference: q.reference, customerName: q.customerName || 'there',
            businessName: cfg.businessName || 'our team',
            staffName: q.preparedByName || cfg.businessName || 'our team',
            total: (0, pricing_1.formatMoney)(q.totalPence, q.currency),
            validUntil: q.validUntil ? new Date(q.validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
            quoteUrl: url,
            poNumber: String(q.poNumber || ''),
            vatNumber: String(q.customerVatNumber || ''),
        };
        const render = (t) => t.replace(/\{\{(\w+)\}\}/g, (_m, k) => { var _a; return (_a = vars[k]) !== null && _a !== void 0 ? _a : ''; });
        return { ok: true, html: (0, emails_1.customerQuoteMail)({ q, cfg, kind: 'quote', body: render(cfg.emailBody || types_1.DEFAULT_CONFIG.emailBody), quoteUrl: url }).html };
    }
    /** Extend an open (or expired) quote's validity; expired quotes revive. */
    async extendValidity(quoteId, days, actor) {
        const q = await this.getQuote(quoteId);
        if (!q)
            throw new Error('Quote not found');
        if (!['sent', 'viewed', 'expired', 'draft'].includes(q.status)) {
            throw new Error(`A ${q.status} quote cannot be extended`);
        }
        const d = Math.min(365, Math.max(1, Math.floor(Number(days) || 30)));
        const revived = q.status === 'expired';
        await this.db.query(`UPDATE quotation SET validUntil = DATE_ADD(NOW(), INTERVAL ? DAY),
                status = ?, expiryReminderSentAt = NULL, updatedAt = NOW() WHERE id = ?`, [d, revived ? 'sent' : q.status, quoteId]);
        await this.logEvent(quoteId, 'updated', `Validity extended by ${d} day(s)${revived ? ' — expired quote revived' : ''}`, actor);
        return this.getQuote(quoteId);
    }
    /** Internal staff comment on the activity trail (never customer-visible). */
    async addComment(quoteId, text, actor) {
        const q = await this.getQuote(quoteId);
        if (!q)
            throw new Error('Quote not found');
        const clean = String(text || '').trim().slice(0, 1000);
        if (!clean)
            throw new Error('Comment is empty');
        await this.logEvent(quoteId, 'comment', clean, actor);
        return this.getQuote(quoteId);
    }
    // ── Crons ───────────────────────────────────────────────────────────
    /** Expire quotes whose validity has passed (free), one by one so each gets its trail entry and event. */
    async expireOverdue(batch = 500) {
        const rows = await this.db.query(`SELECT id FROM quotation WHERE status IN ('sent','viewed') AND validUntil IS NOT NULL AND validUntil < NOW() ORDER BY id LIMIT ${Math.max(1, Math.min(5000, batch))}`);
        let n = 0;
        for (const r of rows) {
            const res = await this.db.query(`UPDATE quotation SET status='expired', updatedAt=NOW() WHERE id = ? AND status IN ('sent','viewed') AND validUntil IS NOT NULL AND validUntil < NOW()`, [r.id], { needAffected: true });
            if (Number((res === null || res === void 0 ? void 0 : res.affectedRows) || 0) === 1) {
                n++;
                await this.logEvent(Number(r.id), 'expired', 'Validity ended');
            }
        }
        if (n)
            core_1.Logger.info(`marked ${n} quote(s) expired`, loggerCtx);
        return n;
    }
    /** Claim one reminder (its column still empty), send it, and release the claim when the e-mail fails. */
    async remind(r, cfg, column, kind) {
        const claim = await this.db.query(`UPDATE quotation SET ${column} = NOW() WHERE id = ? AND ${column} IS NULL`, [r.id], { needAffected: true });
        if (Number((claim === null || claim === void 0 ? void 0 : claim.affectedRows) || 0) !== 1)
            return false;
        const q = await this.getQuote(Number(r.id));
        const res = q ? await this.deliverEmail(q, cfg, kind) : { ok: false };
        if (res.ok)
            return true;
        await this.db.query(`UPDATE quotation SET ${column} = NULL WHERE id = ?`, [r.id]).catch(() => undefined);
        return false;
    }
    /** The hourly reminders (free): one chaser for an unopened quote, one expires-soon reminder. */
    /**
     * `holdExpiry`: quotes whose expiry reminder waits this pass (their
     * last-chance price e-mail just failed for the first time and is tried
     * again next hour; see QuotationProService.takeReminderHolds).
     */
    async runChasers(holdExpiry = new Set()) {
        const out = { chasers: 0, expiryReminders: 0 };
        const configs = await this.getAllConfigs();
        for (const cfg of configs) {
            if (cfg.chaserEnabled) {
                const rows = await this.db.query(`SELECT id FROM quotation
                     WHERE channelId = ? AND status = 'sent' AND viewedAt IS NULL AND chaserSentAt IS NULL
                       AND sentAt IS NOT NULL AND sentAt < DATE_SUB(NOW(), INTERVAL ? DAY)
                       AND (validUntil IS NULL OR validUntil > NOW()) ORDER BY id LIMIT 25`, [cfg.channelId, cfg.chaserAfterDays]);
                for (const r of rows) {
                    if (await this.remind(r, cfg, 'chaserSentAt', 'chaser')) {
                        await this.logEvent(r.id, 'chaser_sent', 'Unopened-quote reminder emailed');
                        out.chasers++;
                    }
                }
            }
            if (cfg.expiryReminderDays > 0) {
                const rows = await this.db.query(`SELECT id FROM quotation
                     WHERE channelId = ? AND status IN ('sent','viewed') AND expiryReminderSentAt IS NULL
                       AND validUntil IS NOT NULL AND validUntil > NOW()
                       AND validUntil < DATE_ADD(NOW(), INTERVAL ? DAY) ORDER BY validUntil LIMIT 25`, [cfg.channelId, cfg.expiryReminderDays]);
                for (const r of rows) {
                    if (holdExpiry.has(Number(r.id)))
                        continue;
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
    static byCurrency(rows, value = 'value') {
        const out = {};
        for (const r of rows) {
            const v = Number((r === null || r === void 0 ? void 0 : r[value]) || 0);
            if (!v)
                continue;
            const c = String(r.currency || 'GBP').toUpperCase();
            out[c] = (out[c] || 0) + v;
        }
        return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
    }
    /**
     * KPIs for the Quotes tab. Money is reported per currency (B5): every
     * value is a `{ GBP: …, EUR: … }` map in minor units.
     */
    async stats(channelId) {
        const where = channelId ? 'WHERE channelId = ?' : '';
        const params = channelId ? [channelId] : [];
        const rows = await this.db.query(`SELECT status, currency, COUNT(*) AS n, SUM(totalPence) AS value FROM quotation ${where} GROUP BY status, currency`, params);
        const statusMap = new Map();
        for (const r of rows) {
            const e = statusMap.get(r.status) || { status: r.status, n: 0, rows: [] };
            e.n += Number(r.n || 0);
            e.rows.push(r);
            statusMap.set(r.status, e);
        }
        const byStatus = [...statusMap.values()].map(e => ({ status: e.status, n: e.n, valueByCurrency: QuotationService_1.byCurrency(e.rows) }));
        const pipeline = QuotationService_1.byCurrency(rows.filter((r) => r.status === 'sent' || r.status === 'viewed'));
        const [resp] = await this.db.query(`SELECT COUNT(*) AS n, AVG(TIMESTAMPDIFF(SECOND, sentAt, respondedAt)) AS avgSeconds
             FROM quotation ${where ? where + ' AND' : 'WHERE'} respondedAt IS NOT NULL AND sentAt IS NOT NULL`, params);
        const [last30] = await this.db.query(`SELECT COUNT(*) AS sent, SUM(CASE WHEN status IN ('accepted','converted') THEN 1 ELSE 0 END) AS won
             FROM quotation ${where ? where + ' AND' : 'WHERE'} sentAt > DATE_SUB(NOW(), INTERVAL 30 DAY)`, params);
        const sent30 = Number((last30 === null || last30 === void 0 ? void 0 : last30.sent) || 0);
        const [req] = await this.db.query(`SELECT COUNT(*) AS n, MIN(requestedAt) AS oldest FROM quotation ${where ? where + ' AND' : 'WHERE'} status = 'requested'`, params);
        // Value won: quotes the customer accepted in the last 30 days (by response date, not send date), per currency.
        const won30 = await this.db.query(`SELECT currency, COUNT(*) AS n, SUM(totalPence) AS value
             FROM quotation ${where ? where + ' AND' : 'WHERE'} respondedAt > DATE_SUB(NOW(), INTERVAL 30 DAY) AND status IN ('accepted','converted')
             GROUP BY currency`, params).catch(() => []);
        return {
            byStatus,
            pipelineByCurrency: pipeline,
            requests: { open: Number((req === null || req === void 0 ? void 0 : req.n) || 0), oldestAt: (req === null || req === void 0 ? void 0 : req.oldest) || null },
            avgResponseHours: (resp === null || resp === void 0 ? void 0 : resp.avgSeconds) ? Math.round(Number(resp.avgSeconds) / 360) / 10 : null,
            last30: {
                sent: sent30, won: Number((last30 === null || last30 === void 0 ? void 0 : last30.won) || 0),
                winRate: sent30 ? Math.round((Number((last30 === null || last30 === void 0 ? void 0 : last30.won) || 0) / sent30) * 100) : null,
                valueWonByCurrency: QuotationService_1.byCurrency(won30),
                accepted: won30.reduce((a, r) => a + Number(r.n || 0), 0),
            },
        };
    }
    /**
     * The last 12 calendar months (free): per month, quotes created, sent and
     * accepted, the win rate on quotes sent that month, and the value won per
     * currency (by the month the customer accepted).
     */
    async monthlyReport(channelId, now = new Date()) {
        const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
        const chan = channelId ? ' AND channelId = ?' : '';
        const p = (extra = []) => [start, ...(channelId ? [channelId] : []), ...extra];
        const created = await this.db.query(`SELECT EXTRACT(YEAR FROM createdAt) AS y, EXTRACT(MONTH FROM createdAt) AS m, COUNT(*) AS n
             FROM quotation WHERE createdAt >= ?${chan} GROUP BY EXTRACT(YEAR FROM createdAt), EXTRACT(MONTH FROM createdAt)`, p());
        const sent = await this.db.query(`SELECT EXTRACT(YEAR FROM sentAt) AS y, EXTRACT(MONTH FROM sentAt) AS m, COUNT(*) AS n,
                    SUM(CASE WHEN status IN ('accepted','converted') THEN 1 ELSE 0 END) AS won
             FROM quotation WHERE sentAt >= ?${chan} GROUP BY EXTRACT(YEAR FROM sentAt), EXTRACT(MONTH FROM sentAt)`, p());
        const won = await this.db.query(`SELECT EXTRACT(YEAR FROM respondedAt) AS y, EXTRACT(MONTH FROM respondedAt) AS m, currency, COUNT(*) AS n, SUM(totalPence) AS value
             FROM quotation WHERE respondedAt >= ?${chan} AND status IN ('accepted','converted')
             GROUP BY EXTRACT(YEAR FROM respondedAt), EXTRACT(MONTH FROM respondedAt), currency`, p());
        const key = (y, m) => `${Number(y)}-${String(Number(m)).padStart(2, '0')}`;
        const months = [];
        for (let i = 0; i < 12; i++) {
            const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
            months.push({ month: key(d.getUTCFullYear(), d.getUTCMonth() + 1), created: 0, sent: 0, sentWon: 0, accepted: 0, winRatePct: null, wonByCurrency: {} });
        }
        const at = (y, m) => months.find(x => x.month === key(y, m));
        for (const r of created) {
            const e = at(r.y, r.m);
            if (e)
                e.created += Number(r.n || 0);
        }
        for (const r of sent) {
            const e = at(r.y, r.m);
            if (e) {
                e.sent += Number(r.n || 0);
                e.sentWon += Number(r.won || 0);
            }
        }
        const currencies = new Set();
        for (const r of won) {
            const e = at(r.y, r.m);
            if (!e)
                continue;
            e.accepted += Number(r.n || 0);
            const c = String(r.currency || 'GBP').toUpperCase();
            if (Number(r.value || 0)) {
                e.wonByCurrency[c] = (e.wonByCurrency[c] || 0) + Number(r.value);
                currencies.add(c);
            }
        }
        for (const e of months)
            e.winRatePct = e.sent ? Math.round((e.sentWon / e.sent) * 1000) / 10 : null;
        return { months, currencies: [...currencies].sort() };
    }
    // ── Usage figures (evaluation + heartbeat stats, weekly report, widget) ──
    /** The store's main currency: the default channel's, else the first channel config's, else GBP. */
    async primaryCurrency() {
        try {
            const ch = await this.channelService.getDefaultChannel();
            if (ch === null || ch === void 0 ? void 0 : ch.defaultCurrencyCode)
                return String(ch.defaultCurrencyCode).toUpperCase();
            const cfg = await this.getConfig(Number(ch === null || ch === void 0 ? void 0 : ch.id) || 1);
            return String(cfg.currency || 'GBP').toUpperCase();
        }
        catch {
            return 'GBP';
        }
    }
    /** Value won (accepted, by response date) in `[from, to)`, per currency. */
    async periodWonByCurrency(from, to) {
        const rows = await this.db.query(`SELECT currency, SUM(totalPence) AS value FROM quotation
             WHERE respondedAt >= ? AND respondedAt < ? AND status IN ('accepted','converted') GROUP BY currency`, [from, to]).catch(() => []);
        return QuotationService_1.byCurrency(rows);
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
    async periodStats(from, to) {
        try {
            const currency = await this.primaryCurrency();
            const [row] = await this.db.query(`SELECT SUM(CASE WHEN createdAt >= ? AND createdAt < ? THEN 1 ELSE 0 END) AS created,
                        SUM(CASE WHEN sentAt >= ? AND sentAt < ? THEN 1 ELSE 0 END) AS sent,
                        SUM(CASE WHEN sentAt >= ? AND sentAt < ? AND status IN ('accepted','converted') THEN 1 ELSE 0 END) AS sentWon,
                        SUM(CASE WHEN respondedAt >= ? AND respondedAt < ? AND status IN ('accepted','converted') THEN 1 ELSE 0 END) AS accepted,
                        SUM(CASE WHEN respondedAt >= ? AND respondedAt < ? AND status IN ('accepted','converted') AND currency = ? THEN totalPence ELSE 0 END) AS wonPence,
                        SUM(CASE WHEN requestedAt >= ? AND requestedAt < ? THEN 1 ELSE 0 END) AS requests
                 FROM quotation WHERE updatedAt >= ?`, [from, to, from, to, from, to, from, to, from, to, currency, from, to, from]);
            const n = (v) => Number(v || 0);
            const sent = n(row === null || row === void 0 ? void 0 : row.sent);
            return {
                quotesCreated: n(row === null || row === void 0 ? void 0 : row.created),
                quotesSent: sent,
                quotesAccepted: n(row === null || row === void 0 ? void 0 : row.accepted),
                valueWonPence: n(row === null || row === void 0 ? void 0 : row.wonPence),
                requestsReceived: n(row === null || row === void 0 ? void 0 : row.requests),
                winRatePct: sent ? Math.round((n(row === null || row === void 0 ? void 0 : row.sentWon) / sent) * 1000) / 10 : 0,
            };
        }
        catch (e) {
            core_1.Logger.warn(`period stats failed: ${e === null || e === void 0 ? void 0 : e.message}`, loggerCtx);
            return {};
        }
    }
    /** Anonymous aggregates for the last 30 days — the evaluation reminder
     *  emails and the daily heartbeat. Numbers only, never personal data. */
    async evalStats() {
        const now = new Date();
        return this.periodStats(new Date(now.getTime() - 30 * DAY_MS), now);
    }
    /**
     * The figures as report lines. Value won is one line per currency when
     * quotes were won in more than one currency, or in a currency other than
     * GBP (the report's money format): never one sum across currencies.
     */
    toDigestStats(current, previous, wonByCurrency) {
        const out = [];
        for (const d of exports.STAT_DEFS) {
            const won = wonByCurrency ? Object.entries(wonByCurrency).filter(([, v]) => v) : [];
            if (d.key === 'valueWonPence' && (won.length > 1 || (won.length === 1 && won[0][0] !== 'GBP'))) {
                out.push({
                    key: d.key, label: d.label, format: 'text',
                    value: won.length, previous: null,
                    text: won.map(([c, v]) => (0, pricing_1.formatMoney)(v, c)).join(' + '),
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
    async recentStats() {
        const now = new Date();
        const from = new Date(now.getTime() - 30 * DAY_MS);
        const stats = this.toDigestStats(await this.evalStats(), undefined, await this.periodWonByCurrency(from, now));
        return stats.filter(s => s.value > 0).slice(0, 3).map(s => ({ label: s.label, value: (0, vendure_licence_sdk_1.formatStat)(s) }));
    }
    /** Three headline figures for the dashboard widget (last 7 days); value won per currency. */
    async widgetStats() {
        const now = new Date();
        const from = new Date(now.getTime() - 7 * DAY_MS);
        const stats = this.toDigestStats(await this.periodStats(from, now), undefined, await this.periodWonByCurrency(from, now));
        const pick = (key, label) => {
            const st = stats.find(x => x.key === key);
            return { label, value: (0, vendure_licence_sdk_1.formatStat)(st) };
        };
        return [pick('quotesSent', 'Quotes sent'), pick('quotesAccepted', 'Accepted'), pick('valueWonPence', 'Value won')];
    }
    // ── Set-up checklist ────────────────────────────────────────────────
    adminUrl() {
        const base = (this.options.publicBaseUrl || '').replace(/\/$/, '');
        return base ? `${base}/admin/extensions/quotations` : null;
    }
    /** Real checks against config, env and the quote table — drives the
     *  card on the admin landing page and the weekly report's tips. */
    async setupChecklist() {
        const configs = await this.db.query(`SELECT channelId, businessName, logoUrl, replyTo, notifyEmail FROM quotation_config`).catch(() => []);
        const [sentRow] = await this.db.query(`SELECT id FROM quotation WHERE sentAt IS NOT NULL LIMIT 1`).catch(() => []);
        const [requestRow] = await this.db.query(`SELECT id FROM quotation WHERE requestedAt IS NOT NULL LIMIT 1`).catch(() => []);
        const prefs = await this.prefs.all();
        const adminUrl = this.adminUrl();
        const docs = 'https://huloglobal.com/vendure-plugins/quotations/';
        const items = [
            {
                key: 'smtp', label: 'Connect an email server', done: !!this.smtpSettings(),
                hint: 'Quotes, chasers and acknowledgements are emailed over SMTP. Set SMTP_SERVER, SMTP_USER, SMTP_PASSWORD and SMTP_FROM in the host environment (or pass smtp in QuotationsPlugin.init()).',
                url: docs,
            },
            {
                key: 'contact', label: 'Add a reply-to and notification address',
                done: configs.some((c) => String(c.replyTo || '').trim() || String(c.notifyEmail || '').trim()),
                hint: 'Settings → Branding & contact: the reply-to address receives customer replies; the notify address hears about every acceptance, decline and storefront request.',
                tab: 'settings',
            },
            {
                key: 'branding', label: 'Save your business name and logo',
                done: configs.some((c) => String(c.businessName || '').trim() || String(c.logoUrl || '').trim()),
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
        if (adminUrl)
            for (const it of items)
                if (!it.url)
                    it.url = adminUrl;
        return { items, complete: items.every(i => i.done) };
    }
    async dismissSetupItem(key) {
        const { items } = await this.setupChecklist();
        const item = items.find(i => i.key === key);
        if (!(item === null || item === void 0 ? void 0 : item.dismissible))
            return false;
        await this.prefs.set(`setup.${key}.dismissed`, '1');
        return true;
    }
    // ── Weekly report ───────────────────────────────────────────────────
    async collectDigest(from, to) {
        var _a, _b, _c;
        const hooks = this.digestHooks;
        const [current, previous, setup, won] = await Promise.all([
            this.periodStats(from, to),
            this.periodStats(new Date(from.getTime() - (to.getTime() - from.getTime())), from),
            this.setupChecklist(),
            this.periodWonByCurrency(from, to),
        ]);
        const adminUrl = this.adminUrl();
        const tips = setup.items.filter(i => !i.done).slice(0, 3)
            .map(i => ({ title: i.label, body: i.hint, url: i.url || adminUrl || undefined, linkLabel: i.url && i.url !== adminUrl ? 'Read how' : 'Open in Admin' }));
        let storeName = null;
        let logoUrl = null;
        let accentColor = null;
        try {
            const ch = await this.channelService.getDefaultChannel();
            const cfg = await this.getConfig(Number(ch === null || ch === void 0 ? void 0 : ch.id) || 1);
            storeName = cfg.businessName || null;
            // The report wears the store's own look, as the quote e-mails do.
            logoUrl = cfg.logoUrl || null;
            accentColor = cfg.accentColor || null;
        }
        catch {
            storeName = null;
        }
        const status = (_a = hooks === null || hooks === void 0 ? void 0 : hooks.licence()) !== null && _a !== void 0 ? _a : null;
        return {
            stats: this.toDigestStats(current, previous, won),
            tips,
            tier: (_b = hooks === null || hooks === void 0 ? void 0 : hooks.tier()) !== null && _b !== void 0 ? _b : 'free',
            licence: (0, vendure_licence_sdk_1.describeLicence)(status),
            evalState: (_c = hooks === null || hooks === void 0 ? void 0 : hooks.evalState()) !== null && _c !== void 0 ? _c : null,
            adminUrl,
            premiumFeatures: exports.PREMIUM_FEATURES,
            storeName,
            logoUrl,
            accentColor,
            settingsHint: 'Change the recipient or stop this weekly report in Admin → Quotations → Settings → Weekly report.',
        };
    }
    async sendDigest(to, mail) {
        const smtp = this.smtpSettings();
        if (smtp) {
            await this.sendWithDeadline(this.transporter(smtp), { from: smtp.from, to, subject: mail.subject, text: mail.text, html: mail.html });
            return;
        }
        const env = (0, vendure_licence_sdk_1.smtpTransportFromEnv)();
        if (!env)
            throw new Error('SMTP is not configured (SMTP_SERVER / SMTP_USER env or plugin options)');
        await env.sendMail({ to, subject: mail.subject, text: mail.text, html: mail.html });
    }
    /** Merchant address, in order: a channel's notify / reply-to address,
     *  the licence customer, the evaluation reminder lead. */
    async digestDefaultRecipient() {
        var _a, _b, _c;
        const configs = await this.db.query(`SELECT notifyEmail, replyTo FROM quotation_config ORDER BY channelId`).catch(() => []);
        for (const field of ['notifyEmail', 'replyTo']) {
            for (const c of configs) {
                const v = String((c === null || c === void 0 ? void 0 : c[field]) || '').trim();
                if (v)
                    return v.split(',')[0].trim();
            }
        }
        const customer = (_c = (0, vendure_licence_sdk_1.describeLicence)((_b = (_a = this.digestHooks) === null || _a === void 0 ? void 0 : _a.licence()) !== null && _b !== void 0 ? _b : null)) === null || _c === void 0 ? void 0 : _c.customer;
        if (customer)
            return customer;
        return this.prefs.get('eval.leadEmail');
    }
    /** This week's report rendered without sending it (admin "Preview"). */
    async digestPreview() {
        const end = new Date();
        const start = new Date(end.getTime() - 7 * DAY_MS);
        const partial = await this.collectDigest(start, end);
        return (0, vendure_licence_sdk_1.composeDigest)({ ...partial, pluginName: PLUGIN_NAME, shortId: PLUGIN_ID, periodStart: start, periodEnd: end });
    }
};
exports.QuotationService = QuotationService;
exports.QuotationService = QuotationService = QuotationService_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [core_1.TransactionalConnection,
        core_1.ChannelService,
        core_1.OrderService,
        core_1.EventBus,
        core_1.RequestContextService,
        core_1.CustomerService,
        core_1.ConfigService])
], QuotationService);
//# sourceMappingURL=quotation.service.js.map