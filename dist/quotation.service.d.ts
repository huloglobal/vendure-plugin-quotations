import { OnModuleInit } from '@nestjs/common';
import { ChannelService, ConfigService, CustomerService, EventBus, Order, OrderService, RequestContext, RequestContextService, TransactionalConnection } from '@vendure/core';
import { PurchaseClaimClient, PluginPrefs, WeeklyDigest, DigestFormat, DigestMail, EvaluationState, LicenceStatus } from '@huloglobal/vendure-licence-sdk';
import { CustomerKind } from './emails';
import { QuotationEventType } from './events';
import { PartNumberDisplay, ResolvedPartNumbers } from './part-numbers';
import { QuoteChannelConfig, QuoteInput, QuotationsPluginOptions, QuoteRequestInput } from './types';
/**
 * What the free tier does not have — shown on the admin banners and in the
 * weekly report. Free: building, sending (and test-sending, marking as sent),
 * the customer page with accept/decline, the PDF, storefront requests,
 * "My quotes", the chaser and expiry reminder, auto-expiry, HULO Payments pay
 * links on acceptance, EventBus events, KPIs and the 12-month report.
 */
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
/** 'send' (to the customer), 'mark_sent' (shared by the store) or 'test' (to staff). */
export type SendMode = 'send' | 'mark_sent' | 'test';
/** A check that may hold a send: return a message to refuse it, or null to let it go. */
export type PreSendGate = (q: any, mode: SendMode, actor: string) => Promise<string | null>;
/** Told about every trail entry (after it is stored). */
export type TrailListener = (e: {
    id: number;
    quoteId: number;
    type: string;
    detail: string;
    actor: string;
}) => void;
export declare class QuotationService implements OnModuleInit {
    private connection;
    private channelService;
    private orderService;
    private eventBus?;
    private requestContextService?;
    private customerService?;
    private configService?;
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
    constructor(connection: TransactionalConnection, channelService: ChannelService, orderService: OrderService, eventBus?: EventBus | undefined, requestContextService?: RequestContextService | undefined, customerService?: CustomerService | undefined, configService?: ConfigService | undefined);
    private get db();
    /** The SQL adapter (MariaDB/MySQL/Postgres) the companion services share. */
    get sql(): import("@huloglobal/vendure-licence-sdk").DbAdapter;
    setOptions(o: QuotationsPluginOptions): void;
    getOptions(): QuotationsPluginOptions;
    private premiumCheck;
    setPremiumCheck(fn: () => boolean): void;
    /** Licensed, or inside the evaluation. */
    isPremium(): boolean;
    private preSendGates;
    addPreSendGate(gate: PreSendGate): void;
    /** The first refusal from a gate, or null. Test sends go through the gates too (they decide whether to hold them). */
    preSend(q: any, mode: SendMode, actor: string): Promise<string | null>;
    private trailListeners;
    onTrail(fn: TrailListener): void;
    /** A request context on the quote's channel for work no admin started (the customer page, the cron, payment events). */
    systemCtx(channelId: number): Promise<RequestContext>;
    onModuleInit(): Promise<void>;
    loadStoredLicenceKey(): Promise<string | null>;
    storeLicenceKey(key: string): Promise<void>;
    clearStoredLicenceKey(): Promise<void>;
    ensureSchema(): Promise<void>;
    private rowToConfig;
    getConfig(channelId: number): Promise<QuoteChannelConfig>;
    getAllConfigs(): Promise<QuoteChannelConfig[]>;
    saveConfig(c: QuoteChannelConfig): Promise<void>;
    /** Whether the channel's catalogue prices include tax (Vendure's Channel.pricesIncludeTax). */
    channelTax(channelId: number): Promise<{
        pricesIncludeTax: boolean;
    }>;
    /**
     * Before 0.10.1 a storefront request on a "prices include tax" channel was
     * priced from the VAT-inclusive catalogue price and VAT was added again.
     * Requests nobody has touched yet (status `requested`, never edited, never
     * sent) are re-priced here, once, with the VAT split out of the price; the
     * trail records the old and new totals. Anything sent or edited is left
     * alone (see the README for the read-only check). Returns the references fixed.
     */
    repairDoubleVatRequests(): Promise<string[]>;
    /** Atomically claims the next quote number for a channel. */
    private nextReference;
    private partCfg;
    /**
     * The `partNumbers` option, checked once per options object against the
     * host's Vendure config: the custom field must be a single, unencrypted
     * text field on ProductVariant and the pattern must compile. Otherwise
     * part numbers are not taken from the catalogue (one warning in the log);
     * the label, `hideSku` and part numbers typed by staff still apply.
     */
    partNumberConfig(): ResolvedPartNumbers;
    private resolvePartNumbers;
    /** The custom field's column, from TypeORM's metadata (any naming strategy), else Vendure's default naming. */
    private customFieldColumnName;
    /** How line codes are shown to customers (label, hideSku). */
    partNumberDisplay(): PartNumberDisplay;
    /** For the admin page: whether part numbers are on, where they come from, and how they show. */
    partNumberSettings(): {
        configured: boolean;
        fromCatalogue: boolean;
        customField: string;
        label: string;
        hideSku: boolean;
        problem: string | null;
    };
    /** The channel's default language (localized part number fields prefer it). */
    private channelLanguage;
    /**
     * Each variant's part number that may be shown to customers (the custom
     * field's value, cleaned, matching the pattern), by variant id. Empty when
     * part numbers are not taken from the catalogue. Never throws.
     */
    catalogueParts(variantIds: unknown[], channelId?: number | null): Promise<Map<number, string>>;
    /**
     * The part numbers of a quote's lines as they are stored: a line sent
     * without one keeps the one stored at its position (an edit from a page
     * or API client that does not know the field); a catalogue line with none
     * takes the variant's from the catalogue; one typed by staff is kept as
     * typed and never replaced.
     */
    private withPartNumbers;
    private sanitizeLines;
    createQuote(channelId: number, input: QuoteInput, actor: string): Promise<any>;
    private replaceLines;
    updateQuote(quoteId: number, input: QuoteInput, actor: string): Promise<any>;
    /**
     * Record or change the customer's PO and VAT numbers, in any state: they
     * are the customer's own references, not part of what they accept (an
     * accepted quote often gets its PO afterwards). A field left out is kept;
     * '' or null removes it. A converted quote's draft order keeps the copy it
     * was given at conversion.
     */
    setReferences(quoteId: number, input: {
        poNumber?: unknown;
        customerVatNumber?: unknown;
    }, actor: string): Promise<any>;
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
    /**
     * Add an entry to the quote's activity trail, then tell the listeners
     * (webhooks, pay links) and publish a {@link QuotationEvent} on the
     * EventBus for the types subscribers care about.
     */
    logEvent(quoteId: number, type: string, detail: string, actor?: string): Promise<void>;
    /** Publish a QuotationEvent (never throws; subscribers run after this request's work). */
    publishEvent(quoteIdOrQuote: number | any, type: QuotationEventType, detail: string, actor?: string): Promise<void>;
    quoteUrl(token: string): string;
    private smtpSettings;
    private mailer;
    /** One pooled transport per SMTP configuration, with sane timeouts (nodemailer defaults are 2 min / 10 min). */
    private transporter;
    /** sendMail with a hard deadline so a stuck SMTP host cannot hold a request or the cron. */
    private sendWithDeadline;
    /**
     * The quote's validity period in days: as set in the editor, else derived
     * from the stored dates (quotes made before 0.9.0), else the channel default.
     */
    validityDaysOf(q: any, cfg?: QuoteChannelConfig): number;
    /**
     * E-mail the quote to the customer and open it for their response. A
     * first send (draft or request) starts the validity period, so the e-mail
     * (and its PDF) carry the new date; a resend keeps the date, and a quote
     * whose date has passed must be extended first. Free.
     */
    sendQuote(quoteId: number, actor: string): Promise<{
        ok: boolean;
        reason?: string;
    }>;
    /**
     * The store shared the quote itself (the PDF, or the customer link by its
     * own e-mail): open it for the customer's response without e-mailing.
     * Only a draft or a request moves, and its validity starts now. Free.
     */
    markSent(quoteId: number, actor: string): Promise<{
        ok: boolean;
        reason?: string;
    }>;
    /** The {{placeholders}} every customer e-mail can use. */
    emailVars(q: any, cfg: QuoteChannelConfig, extra?: Record<string, string>): Record<string, string>;
    private deliverEmail;
    /** Whether quote e-mails can go at all (SMTP from the options or the SMTP_* environment). */
    mailConfigured(): boolean;
    /**
     * The last-chance price e-mail (premium; sent once by the hourly job): `q` carries the reduced price,
     * `offer` the percentage and the total it replaces. The shared design, with the PDF when the channel
     * attaches it.
     */
    sendExpiryOfferEmail(q: any, cfg: QuoteChannelConfig, offer: {
        percent: number;
        wasPence: number;
    }): Promise<{
        ok: boolean;
        reason?: string;
    }>;
    /**
     * One e-mail to the customer (or `to`, for a test), as the member of staff
     * who prepared the quote: their name fronts the From header and replies go
     * straight to them. Templates use {{placeholders}} (see emailVars). The
     * template text sits in the shared e-mail design (emails.ts) with the
     * quote's summary and button; a plain-text part goes with it.
     */
    emailCustomer(q: any, cfg: QuoteChannelConfig, subjectTpl: string, bodyTpl: string, opts?: {
        to?: string;
        test?: boolean;
        attachPdf?: boolean;
        button?: {
            url: string;
            label: string;
        };
        vars?: Record<string, string>;
        kind?: CustomerKind;
        amountDue?: string;
        offer?: {
            percent: number;
            wasPence: number;
        };
    }): Promise<{
        ok: boolean;
        reason?: string;
    }>;
    /** A note to members of staff (approvals), in the compact e-mail design. Never throws. */
    mailStaff(to: string[], subject: string, mail: {
        html: string;
        text: string;
    } | string): Promise<boolean>;
    /** The admin link to one quote, when the admin URL is known. */
    quoteAdminUrl(quoteId: number): string;
    /** Fire-and-forget notification to the merchant (request, first view, accept/decline). */
    private notifyMerchant;
    /** The rows every store notification about a quote shows. */
    private quoteRows;
    private adminButton;
    markViewed(token: string): Promise<any | null>;
    /**
     * `version` is the fingerprint the quote page embedded (see quote-version.ts); an acceptance must carry the current one.
     * `refs` are the optional PO and VAT numbers from the accept form: saved with an acceptance (an empty
     * field keeps what the quote already has), ignored on a decline. They are the customer's own references,
     * so they are not part of the fingerprint.
     */
    respond(token: string, action: 'accept' | 'decline', name: string, comment: string, version?: string, refs?: {
        poNumber?: unknown;
        vatNumber?: unknown;
    }): Promise<{
        ok: boolean;
        reason?: string;
        quote?: any;
    }>;
    /**
     * Why an acceptance from a page opened earlier is refused. When the only change since is the last-chance
     * price (the page showed exactly the quote before it), the customer is told the price came down and what
     * it is now; they accept again from the page, which shows the current version. Otherwise the general reason.
     * Either way nothing is accepted at a price other than the stored one.
     */
    private changedSinceOpened;
    /**
     * Creates a draft Order from an accepted quote. Catalogue-linked lines
     * are added as real order lines; the difference between catalogue and
     * quoted pricing (plus any free-text lines) lands as a single
     * "Quotation …" surcharge, so the draft order total equals the quote
     * total exactly. The admin completes the draft as usual.
     */
    convertToDraftOrder(ctx: RequestContext, quoteId: number, actor: string, opts?: {
        system?: boolean;
    }): Promise<{
        ok: boolean;
        reason?: string;
        orderId?: number;
        orderCode?: string;
    }>;
    /**
     * Put the quote's customer on the draft order: the linked account, else an
     * existing customer with the quote's e-mail address (never renamed), else
     * a new guest customer. Best effort: a failure leaves the draft without a
     * customer, as before, for the admin to set.
     */
    private attachCustomer;
    /**
     * Carry the customer's PO and VAT numbers onto the draft order, where the
     * host has a place for them: the Order custom field `poNumber` and the
     * billing address's `vat` (an Address custom field), each only when the
     * host's Vendure config defines it (checked at runtime, never assumed). A
     * private order note records both either way. Best effort: a failure
     * leaves them on the quote and never fails the conversion.
     */
    private carryReferences;
    /**
     * Keep a converted draft order at the quoted price when it leaves Draft. Vendure 3.8+
     * recalculates every order on the transition to ArrangingPayment, so catalogue price or
     * promotion changes made after the conversion would otherwise move the total away from the
     * price the customer accepted. Called by the plugin's order process inside the transition's
     * transaction; re-balances the quote surcharge on the in-memory order, which Vendure saves.
     * Leaves orders alone that are not from a quote, or whose lines an admin has since changed.
     * Shipping is not part of a quote and is left as it is.
     */
    keepQuotedTotal(ctx: RequestContext, order: Order): Promise<'not-a-quote' | 'unchanged' | 'lines-changed' | 'repriced'>;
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
    /** Requests from this address in the last hour, from the database (shared by every process, kept across restarts). */
    private recentRequestsFor;
    /**
     * `customerId` is the signed-in storefront customer, when the request
     * carried a shop session: the request is then linked to that account (and
     * shows under "My quotes"). Guest requests are never linked by e-mail.
     */
    createRequest(channelId: number, input: QuoteRequestInput, clientKey: string, customerId?: number | null, clientIp?: string | null): Promise<{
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
    /** Catalogue search for the editor; each row carries the variant's part number ('' when none, or when part numbers are off). */
    searchVariants(channelId: number, term: string, lang?: string): Promise<any[]>;
    private searchVariantRows;
    /** Administrators for the "send as" picker. */
    searchStaff(term: string): Promise<any[]>;
    /** The signed-in administrator, for defaulting the "send as" picker. */
    staffForUser(userId: number): Promise<{
        name: string;
        email: string;
    } | null>;
    /** Existing Vendure customers for the editor's customer picker. */
    searchCustomers(term: string, channelId?: number | null): Promise<any[]>;
    /** Send the real quote email to a staff address instead of the customer. The quote does not change. Free. */
    testSend(quoteId: number, to: string): Promise<{
        ok: boolean;
        reason?: string;
    }>;
    /**
     * The customer quote page exactly as the customer would see it, for staff:
     * it does not count as an opening and its accept form is switched off.
     */
    staffPreviewHtml(quoteId: number): Promise<string | null>;
    /** Payment / deposit text and buttons for the customer page (filled in by the payment service). */
    pageExtrasProvider: ((q: any) => Promise<{
        payUrl?: string;
        payLabel?: string;
        paid?: boolean;
        depositText?: string;
    }>) | null;
    pageExtras(q: any): Promise<{
        payUrl?: string;
        payLabel?: string;
        paid?: boolean;
        depositText?: string;
        pdfUrl?: string;
    }>;
    /**
     * The quote as a PDF (free). The "accept online" line is printed while the
     * customer can still respond. Drafts render with the dates they would get
     * if sent now.
     */
    quotePdf(quoteId: number | null, token?: string): Promise<{
        filename: string;
        pdf: Buffer;
    } | null>;
    /** The customer id behind a storefront session's user, or null. */
    customerIdForUser(userId: number | string | null | undefined): Promise<number | null>;
    /**
     * Quotes linked to one customer account (customerId), never matched by
     * e-mail: each row carries the quote's secret link. Drafts are the store's
     * work in progress and never shown; requests show as "awaiting price".
     */
    quotesForCustomer(customerId: number, channelId?: number | null): Promise<any[]>;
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
    /** Expire quotes whose validity has passed (free), one by one so each gets its trail entry and event. */
    expireOverdue(batch?: number): Promise<number>;
    /** Claim one reminder (its column still empty), send it, and release the claim when the e-mail fails. */
    private remind;
    /** The hourly reminders (free): one chaser for an unopened quote, one expires-soon reminder. */
    /**
     * `holdExpiry`: quotes whose expiry reminder waits this pass (their
     * last-chance price e-mail just failed for the first time and is tried
     * again next hour; see QuotationProService.takeReminderHolds).
     */
    runChasers(holdExpiry?: ReadonlySet<number>): Promise<{
        chasers: number;
        expiryReminders: number;
    }>;
    /** Per-currency sums: money is never added across currencies. */
    private static byCurrency;
    /**
     * KPIs for the Quotes tab. Money is reported per currency (B5): every
     * value is a `{ GBP: …, EUR: … }` map in minor units.
     */
    stats(channelId: number | null): Promise<any>;
    /**
     * The last 12 calendar months (free): per month, quotes created, sent and
     * accepted, the win rate on quotes sent that month, and the value won per
     * currency (by the month the customer accepted).
     */
    monthlyReport(channelId: number | null, now?: Date): Promise<{
        months: any[];
        currencies: string[];
    }>;
    /** The store's main currency: the default channel's, else the first channel config's, else GBP. */
    primaryCurrency(): Promise<string>;
    /** Value won (accepted, by response date) in `[from, to)`, per currency. */
    periodWonByCurrency(from: Date, to: Date): Promise<Record<string, number>>;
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
    periodStats(from: Date, to: Date): Promise<Record<string, number>>;
    /** Anonymous aggregates for the last 30 days — the evaluation reminder
     *  emails and the daily heartbeat. Numbers only, never personal data. */
    evalStats(): Promise<Record<string, number>>;
    /**
     * The figures as report lines. Value won is one line per currency when
     * quotes were won in more than one currency, or in a currency other than
     * GBP (the report's money format): never one sum across currencies.
     */
    private toDigestStats;
    /** Top three non-zero 30-day figures, formatted for the admin banner. */
    recentStats(): Promise<{
        label: string;
        value: string;
    }[]>;
    /** Three headline figures for the dashboard widget (last 7 days); value won per currency. */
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