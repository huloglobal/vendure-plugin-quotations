import { OnModuleInit } from '@nestjs/common';
import { ChannelService, OrderService, RequestContext, TransactionalConnection } from '@vendure/core';
import { PurchaseClaimClient, PluginPrefs, WeeklyDigest, DigestFormat, DigestMail, EvaluationState, LicenceStatus } from '@huloglobal/vendure-licence-sdk';
import { QuoteChannelConfig, QuoteInput, QuotationsPluginOptions, QuoteRequestInput } from './types';
/** What the free tier loses — shown on the admin banners and in the weekly report. */
export declare const PREMIUM_FEATURES: string[];
/** The usage figures this plugin reports (evaluation + heartbeat stats,
 *  weekly report, dashboard widget). Keys are stable; every value is a
 *  count, pence or percent for one period — never personal data. */
export declare const STAT_DEFS: {
    key: string;
    label: string;
    format: DigestFormat;
}[];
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
export declare class QuotationService implements OnModuleInit {
    private connection;
    private channelService;
    private orderService;
    private options;
    private licenceStore;
    /** Small per-plugin settings (weekly report recipient, dismissed set-up items, trial lead). */
    readonly prefs: PluginPrefs;
    private digestHooks;
    private weeklyDigest;
    initDigest(hooks: DigestHooks): WeeklyDigest;
    digest(): WeeklyDigest | null;
    private purchaseClaim;
    initPurchaseClaim(hooks: {
        packageName: string;
        instanceId: () => string | null;
        onLicence: (key: string) => Promise<boolean>;
    }): PurchaseClaimClient;
    constructor(connection: TransactionalConnection, channelService: ChannelService, orderService: OrderService);
    private get db();
    setOptions(o: QuotationsPluginOptions): void;
    getOptions(): QuotationsPluginOptions;
    onModuleInit(): Promise<void>;
    loadStoredLicenceKey(): Promise<string | null>;
    storeLicenceKey(key: string): Promise<void>;
    clearStoredLicenceKey(): Promise<void>;
    ensureSchema(): Promise<void>;
    private rowToConfig;
    getConfig(channelId: number): Promise<QuoteChannelConfig>;
    getAllConfigs(): Promise<QuoteChannelConfig[]>;
    saveConfig(c: QuoteChannelConfig): Promise<void>;
    /** Atomically claims the next quote number for a channel. */
    private nextReference;
    private sanitizeLines;
    createQuote(channelId: number, input: QuoteInput, actor: string): Promise<any>;
    private replaceLines;
    updateQuote(quoteId: number, input: QuoteInput, actor: string): Promise<any>;
    deleteQuote(quoteId: number): Promise<void>;
    cancelQuote(quoteId: number, actor: string): Promise<any>;
    duplicateQuote(quoteId: number, actor: string, asRevision?: boolean): Promise<any>;
    getQuote(quoteId: number): Promise<any | null>;
    getQuoteByToken(token: string): Promise<any | null>;
    listQuotes(channelId: number | null, opts: {
        status?: string;
        search?: string;
        page?: number;
        perPage?: number;
    }): Promise<any>;
    private logEvent;
    quoteUrl(token: string): string;
    private smtpSettings;
    private mailer;
    /** One pooled transport per SMTP configuration, with sane timeouts (nodemailer defaults are 2 min / 10 min). */
    private transporter;
    /** sendMail with a hard deadline so a stuck SMTP host cannot hold a request or the cron. */
    private sendWithDeadline;
    sendQuote(quoteId: number, actor: string): Promise<{
        ok: boolean;
        reason?: string;
    }>;
    private deliverEmail;
    /** Fire-and-forget notification to the merchant on accept/decline. */
    private notifyMerchant;
    markViewed(token: string): Promise<any | null>;
    /** `version` is the fingerprint the quote page embedded (see quote-version.ts); an acceptance must carry the current one. */
    respond(token: string, action: 'accept' | 'decline', name: string, comment: string, version?: string): Promise<{
        ok: boolean;
        reason?: string;
        quote?: any;
    }>;
    /**
     * Creates a draft Order from an accepted quote. Catalogue-linked lines
     * are added as real order lines; the difference between catalogue and
     * quoted pricing (plus any free-text lines) lands as a single
     * "Quotation …" surcharge, so the draft order total equals the quote
     * total exactly. The admin completes the draft as usual.
     */
    convertToDraftOrder(ctx: RequestContext, quoteId: number, actor: string): Promise<{
        ok: boolean;
        reason?: string;
        orderId?: number;
        orderCode?: string;
    }>;
    private requestHits;
    /** Sliding-window throttle for the public request endpoint. */
    private requestAllowed;
    /** Resolve a storefront channel token (or nothing) to a channel id. */
    channelIdForToken(token: string): Promise<number>;
    /** Live catalogue lookup for requested lines (by variant id or SKU). */
    private priceRequestedLines;
    /**
     * Public entry point: a storefront (or any site) posts what the customer
     * wants; a `requested` quote lands in the admin inbox with catalogue
     * lines pre-priced at list, the merchant is notified and the customer
     * gets an acknowledgement carrying the reference. Never throws for
     * bots: honeypot hits look successful and persist nothing.
     */
    createRequest(channelId: number, input: QuoteRequestInput, clientKey: string): Promise<{
        ok: boolean;
        reference?: string;
        reason?: string;
    }>;
    private ackSentAt;
    private ackHour;
    /** One acknowledgement per recipient per day (in memory, and across restarts/processes via the event log) and a per-process hourly cap. */
    private ackAllowed;
    /** Best-effort acknowledgement to the customer (never fails the request). */
    private sendRequestAck;
    /** Per channel+language: which catalogue the search reads (see catalogue-search.ts); re-checked every minute. */
    private catalogueSources;
    private catalogueSource;
    searchVariants(channelId: number, term: string, lang?: string): Promise<any[]>;
    /** Administrators for the "send as" picker. */
    searchStaff(term: string): Promise<any[]>;
    /** The signed-in administrator, for defaulting the "send as" picker. */
    staffForUser(userId: number): Promise<{
        name: string;
        email: string;
    } | null>;
    /** Existing Vendure customers for the editor's customer picker. */
    searchCustomers(term: string): Promise<any[]>;
    /** Send the real quote email to a staff address instead of the customer. */
    testSend(quoteId: number, to: string): Promise<{
        ok: boolean;
        reason?: string;
    }>;
    /** The customer email, rendered for preview. */
    previewEmail(quoteId: number): Promise<{
        ok: boolean;
        html?: string;
        reason?: string;
    }>;
    /** Extend an open (or expired) quote's validity; expired quotes revive. */
    extendValidity(quoteId: number, days: number, actor: string): Promise<any>;
    /** Internal staff comment on the activity trail (never customer-visible). */
    addComment(quoteId: number, text: string, actor: string): Promise<any>;
    expireOverdue(): Promise<number>;
    runChasers(): Promise<{
        chasers: number;
        expiryReminders: number;
    }>;
    stats(channelId: number | null): Promise<any>;
    /**
     * Counts for one period `[from, to)`:
     *  - quotesCreated / quotesSent / requestsReceived — by their own timestamp
     *  - quotesAccepted + valueWonPence — accepted (or since converted) with the
     *    customer's response inside the period
     *  - winRatePct — of the quotes *sent* in the period, the share accepted so far
     * Every event also bumps `updatedAt`, so the scan is bounded by it.
     */
    periodStats(from: Date, to: Date): Promise<Record<string, number>>;
    /** Anonymous aggregates for the last 30 days — the evaluation reminder
     *  emails and the daily heartbeat. Numbers only, never personal data. */
    evalStats(): Promise<Record<string, number>>;
    private toDigestStats;
    /** Top three non-zero 30-day figures, formatted for the admin banner. */
    recentStats(): Promise<{
        label: string;
        value: string;
    }[]>;
    /** Three headline figures for the dashboard widget (last 7 days). */
    widgetStats(): Promise<{
        label: string;
        value: string;
    }[]>;
    private adminUrl;
    /** Real checks against config, env and the quote table — drives the
     *  card on the admin landing page and the weekly report's tips. */
    setupChecklist(): Promise<{
        items: SetupItem[];
        complete: boolean;
    }>;
    dismissSetupItem(key: string): Promise<boolean>;
    private collectDigest;
    private sendDigest;
    /** Merchant address, in order: a channel's notify / reply-to address,
     *  the licence customer, the evaluation reminder lead. */
    private digestDefaultRecipient;
    /** This week's report rendered without sending it (admin "Preview"). */
    digestPreview(): Promise<DigestMail>;
}
//# sourceMappingURL=quotation.service.d.ts.map