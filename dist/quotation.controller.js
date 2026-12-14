"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuotationController = void 0;
exports.channelScope = channelScope;
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
const common_1 = require("@nestjs/common");
const core_1 = require("@vendure/core");
const vendure_licence_sdk_1 = require("@huloglobal/vendure-licence-sdk");
const no_store_1 = require("./no-store");
const rate_limit_1 = require("./rate-limit");
const quotation_service_1 = require("./quotation.service");
const pro_service_1 = require("./pro.service");
const payment_service_1 = require("./payment.service");
const pro_settings_1 = require("./pro-settings");
const approvals_1 = require("./approvals");
const plugin_1 = require("./plugin");
const templates_1 = require("./templates");
const client_ip_1 = require("./client-ip");
const PLUGIN_ID = 'vendure-plugin-quotations';
const BUY_URL = `https://elite.charity/licence/buy/${PLUGIN_ID}`;
function denyUnlessAdmin(ctx, res, write) {
    const needed = write === 'superadmin' ? [core_1.Permission.SuperAdmin] : write ? [core_1.Permission.UpdateSettings] : [core_1.Permission.ReadSettings];
    if (!(0, vendure_licence_sdk_1.isAdminApiSession)(ctx) || !ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}
const DEFAULT_CHANNEL_CODE = '__default_channel__';
/**
 * The channels an admin request may see or change. `userHasPermissions` only proves the
 * permission on the ACTIVE channel (the `vendure-token` header), so an administrator whose
 * role covers one channel could read and change every channel's quotes, customers and
 * settings. Holding the permission on the default channel means every channel; otherwise
 * only the active channel.
 */
function channelScope(ctx, write = false) {
    var _a, _b;
    const needed = write ? core_1.Permission.UpdateSettings : core_1.Permission.ReadSettings;
    const def = (((_b = (_a = ctx.session) === null || _a === void 0 ? void 0 : _a.user) === null || _b === void 0 ? void 0 : _b.channelPermissions) || []).find((c) => c.code === DEFAULT_CHANNEL_CODE);
    if (def && (def.permissions.includes(needed) || def.permissions.includes(core_1.Permission.SuperAdmin)))
        return null;
    return [Number(ctx.channelId)];
}
/** Install-wide settings (licence, weekly report, webhooks, sales reports, Pro settings): default-channel admins only. */
function denyUnlessInstallAdmin(ctx, res, write) {
    if (denyUnlessAdmin(ctx, res, write))
        return true;
    if (channelScope(ctx, write !== false) !== null) {
        res.status(403).json({ error: 'forbidden', message: 'Install-wide settings need a role on the default channel.' });
        return true;
    }
    return false;
}
/**
 * The channel filter for a request that names one (or none = "all"): `undefined` when the
 * named channel is outside the caller's scope; a scoped caller asking for "all" gets their own.
 */
function scopedChannelFilter(ctx, raw, write = false) {
    const scope = channelScope(ctx, write);
    const id = raw === undefined || raw === null || raw === '' ? null : Number(raw);
    if (id !== null && (!Number.isInteger(id) || id <= 0))
        return undefined;
    if (!scope)
        return id;
    if (id === null)
        return scope[0];
    return scope.includes(id) ? id : undefined;
}
/** Premium = licensed OR inside the 14-day evaluation. */
function denyUnlessPremium(res, feature = 'This feature') {
    if (plugin_1.QuotationsPlugin.hasPremiumAccess())
        return false;
    res.status(402).json({
        error: 'licence-required',
        message: `${feature} needs a licence (or the 14-day evaluation). Quoting, sending, reminders and pay links stay free.`,
        buyUrl: BUY_URL,
    });
    return true;
}
/** Map a thrown error to a response: a premium refusal is a 402, everything else a 400. */
function fail(res, e) {
    if (e instanceof pro_service_1.PremiumRequired) {
        return res.status(402).json({ error: 'licence-required', message: e.message, buyUrl: BUY_URL });
    }
    return res.status(400).json({ error: (e === null || e === void 0 ? void 0 : e.message) || 'failed', message: (e === null || e === void 0 ? void 0 : e.message) || 'failed' });
}
/** Public routes, per client address and sliding minute. */
const PDF_PER_MINUTE = 20;
/** Quote page views (a customer re-opening their quote, a printer, a link preview). */
const PAGE_PER_MINUTE = 120;
/** Accept / decline posts: a person needs a handful; more is guessing tokens or a loop. */
const RESPOND_PER_MINUTE = 20;
let QuotationController = class QuotationController {
    constructor(service, pro, payments) {
        this.service = service;
        this.pro = pro;
        this.payments = payments;
        /** Exposed for tests. */
        this.limiter = new rate_limit_1.HitLimiter();
    }
    pdfAllowed(key) {
        return this.limiter.allow('pdf', key, PDF_PER_MINUTE);
    }
    // ── Public: the customer quote page ────────────────────────────────
    async publicQuote(req, token, res) {
        (0, no_store_1.noStore)(res);
        if (!this.limiter.allow('page', req.ip || 'unknown', PAGE_PER_MINUTE))
            return res.status(429).type('text').send('Too many requests — try again in a minute.');
        const q = await this.service.markViewed(String(token || ''));
        if (!q || q.status === 'draft' || q.status === 'requested')
            return res.status(404).type('html').send(this.notFoundHtml());
        const cfg = await this.service.getConfig(q.channelId);
        return res.type('html').send((0, templates_1.renderQuotePage)(q, cfg, { extra: await this.service.pageExtras(q), codes: this.service.partNumberDisplay() }));
    }
    /** The quote as a PDF, from the customer link. Does not count as opening the quote. */
    async publicPdf(req, token, res) {
        (0, no_store_1.noStore)(res);
        if (!this.pdfAllowed(req.ip || 'unknown'))
            return res.status(429).type('text').send('Too many downloads — try again in a minute.');
        const q = await this.service.getQuoteByToken(String(token || ''));
        if (!q || q.status === 'draft' || q.status === 'requested')
            return res.status(404).type('html').send(this.notFoundHtml());
        const out = await this.service.quotePdf(Number(q.id));
        if (!out)
            return res.status(404).type('html').send(this.notFoundHtml());
        res.setHeader('Content-Disposition', `inline; filename="${out.filename}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.type('application/pdf').send(out.pdf);
    }
    // ── Storefront: "My quotes" for the signed-in customer ──────────────
    /**
     * The signed-in customer's quotes on this channel (shop session cookie or
     * bearer token, channel from the `vendure-token` header). Each row has the
     * quote link, the PDF link and, when one is due, the pay link.
     */
    async myQuotes(ctx, res) {
        (0, no_store_1.noStore)(res);
        const customerId = await this.service.customerIdForUser(ctx.activeUserId);
        if (!customerId)
            return res.status(401).json({ error: 'not-signed-in', message: 'Sign in to see your quotes.' });
        return res.json({ items: await this.service.quotesForCustomer(customerId, Number(ctx.channelId) || null) });
    }
    async publicRespond(req, token, body, res) {
        (0, no_store_1.noStore)(res);
        if (!this.limiter.allow('respond', req.ip || 'unknown', RESPOND_PER_MINUTE))
            return res.status(429).type('text').send('Too many attempts — try again in a minute.');
        const action = (body === null || body === void 0 ? void 0 : body.action) === 'decline' ? 'decline' : 'accept';
        const result = await this.service.respond(String(token || ''), action, String((body === null || body === void 0 ? void 0 : body.name) || ''), String((body === null || body === void 0 ? void 0 : body.comment) || ''), String((body === null || body === void 0 ? void 0 : body.v) || ''), { poNumber: body === null || body === void 0 ? void 0 : body.poNumber, vatNumber: body === null || body === void 0 ? void 0 : body.vatNumber });
        const q = result.quote || (await this.service.getQuoteByToken(String(token || '')));
        if (!q)
            return res.status(404).type('html').send(this.notFoundHtml());
        const cfg = await this.service.getConfig(q.channelId);
        return res.type('html').send((0, templates_1.renderQuotePage)(q, cfg, {
            message: result.ok
                ? (action === 'accept'
                    ? (cfg.payLinkOnAccept && this.payments.available() ? 'Thank you — your acceptance has been recorded. Your payment link is on its way by e-mail.' : 'Thank you — your acceptance has been recorded.')
                    : 'Thanks for letting us know.')
                : result.reason,
            done: result.ok,
            extra: await this.service.pageExtras(q),
            codes: this.service.partNumberDisplay(),
        }));
    }
    // ── Public: customer-initiated quote requests ───────────────────────
    /** Storefronts POST here (JSON). Channel from the `vendure-token` header
     *  or `channelToken` in the body; falls back to the default channel. */
    async publicRequest(ctx, req, body, res) {
        var _a;
        const token = String(req.headers['vendure-token'] || (body === null || body === void 0 ? void 0 : body.channelToken) || '');
        const channelId = await this.service.channelIdForToken(token);
        // req.ip (the host's own trust-proxy setting), or the shopper's address relayed by a storefront
        // server that proved itself with the shared secret (trustedClientIp option); never a bare header.
        const clientIp = (0, client_ip_1.requestClientIp)(req, this.service.getOptions().trustedClientIp);
        const clientKey = clientIp || String((body === null || body === void 0 ? void 0 : body.email) || '');
        try {
            // A signed-in storefront customer's request is linked to their account ("My quotes").
            const customerId = await this.service.customerIdForUser(ctx === null || ctx === void 0 ? void 0 : ctx.activeUserId).catch(() => null);
            const result = await this.service.createRequest(channelId, body || {}, clientKey, customerId, clientIp);
            if (!result.ok)
                return res.status(((_a = result.reason) === null || _a === void 0 ? void 0 : _a.startsWith('Too many')) ? 429 : 400).json({ ok: false, message: result.reason });
            return res.status(200).json({ ok: true, reference: result.reference, message: result.reference ? `Thanks — your request ${result.reference} is with our team.` : 'Thanks — your request is with our team.' });
        }
        catch (e) {
            return res.status(500).json({ ok: false, message: 'Could not record the request right now — please try again shortly.' });
        }
    }
    notFoundHtml() {
        return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<div style="font-family:Arial,sans-serif;max-width:520px;margin:60px auto;padding:24px;text-align:center;color:#0f172a">
<h1 style="font-size:22px">Quotation not found</h1>
<p style="color:#475569;line-height:1.6">This quotation link is invalid or has been withdrawn. Reply to the email it arrived in and we'll send a fresh one.</p></div>`;
    }
    // ── Admin: meta / licence / update ─────────────────────────────────
    async meta(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const updater = plugin_1.QuotationsPlugin.getUpdateChecker();
        const licence = plugin_1.QuotationsPlugin.getLicenceStatus();
        const evalState = plugin_1.QuotationsPlugin.getEvalState();
        const summary = (0, vendure_licence_sdk_1.describeLicence)(licence);
        return res.json({
            name: plugin_1.QuotationsPlugin.getPackageName(),
            version: plugin_1.QuotationsPlugin.getPackageVersion(),
            update: updater ? updater.getStatus() : null,
            selfUpdate: (0, vendure_licence_sdk_1.selfUpdateEnv)(),
            licensed: !!(licence === null || licence === void 0 ? void 0 : licence.valid),
            licence: summary,
            licenceMessage: (licence === null || licence === void 0 ? void 0 : licence.valid) ? '' : ((licence === null || licence === void 0 ? void 0 : licence.message) || 'No licence key configured'),
            tier: this.tier(),
            eval: evalState,
            notice: (0, vendure_licence_sdk_1.licenceLifecycleNotice)(summary, evalState, PLUGIN_ID),
            premiumFeatures: quotation_service_1.PREMIUM_FEATURES,
            recentStats: await this.service.recentStats(),
            buyUrl: BUY_URL,
            // 0.13.0: manufacturer part numbers on quote lines (the editor's "Part no." column).
            partNumbers: this.service.partNumberSettings(),
        });
    }
    tier() {
        var _a;
        return plugin_1.QuotationsPlugin.isLicensed() ? 'paid' : (((_a = plugin_1.QuotationsPlugin.getEvalState()) === null || _a === void 0 ? void 0 : _a.active) ? 'trial' : 'free');
    }
    // ── Admin: set-up checklist, weekly report, dashboard widget ───────
    /** The set-up checklist is premium: without premium it reports nothing to do (and the card stays hidden). */
    async setup(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        if (!plugin_1.QuotationsPlugin.hasPremiumAccess())
            return res.json({ items: [], complete: true, locked: true });
        return res.json(await this.service.setupChecklist());
    }
    /** Dismiss an optional checklist item (only the ones marked dismissible). */
    async setupDismiss(ctx, res, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (denyUnlessPremium(res, 'The set-up checklist'))
            return;
        const ok = await this.service.dismissSetupItem(String((body === null || body === void 0 ? void 0 : body.key) || ''));
        if (!ok)
            return res.status(400).json({ ok: false, message: 'That item cannot be dismissed' });
        return res.json(await this.service.setupChecklist());
    }
    async digestSettings(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const d = this.service.digest();
        if (!d)
            return res.status(503).json({ message: 'Weekly report not initialised' });
        return res.json({ ...(await d.settings()), premium: plugin_1.QuotationsPlugin.hasPremiumAccess() });
    }
    async digestUpdate(ctx, res, body) {
        var _a;
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        const d = this.service.digest();
        if (!d)
            return res.status(503).json({ message: 'Weekly report not initialised' });
        const patch = {};
        if (typeof (body === null || body === void 0 ? void 0 : body.enabled) === 'boolean')
            patch.enabled = body.enabled;
        if (body && 'recipient' in body)
            patch.recipient = body.recipient === null ? null : String((_a = body.recipient) !== null && _a !== void 0 ? _a : '');
        try {
            return res.json({ ...(await d.updateSettings(patch)), premium: plugin_1.QuotationsPlugin.hasPremiumAccess() });
        }
        catch (e) {
            return res.status(400).json({ message: (e === null || e === void 0 ? void 0 : e.message) || 'Invalid settings' });
        }
    }
    /** Send the week-to-date report now (does not move the weekly clock). */
    async digestSendTest(ctx, res, body) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        if (denyUnlessPremium(res, 'The weekly report'))
            return;
        const d = this.service.digest();
        if (!d)
            return res.status(503).json({ sent: false, to: null, reason: 'Weekly report not initialised' });
        const r = await d.sendNow(String((body === null || body === void 0 ? void 0 : body.to) || '').trim() || null);
        return res.json({ sent: r.sent, to: r.to, reason: r.reason, subject: r.preview.subject });
    }
    /** This week's report as HTML, for the Preview button. */
    async digestPreview(ctx, res) {
        (0, no_store_1.noStore)(res);
        if (denyUnlessInstallAdmin(ctx, res, false))
            return;
        if (denyUnlessPremium(res, 'The weekly report'))
            return;
        const mail = await this.service.digestPreview();
        return res.type('html').send(mail.html);
    }
    /** Light payload for the Admin dashboard widget (last 7 days). */
    async widget(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const licence = plugin_1.QuotationsPlugin.getLicenceStatus();
        const evalState = plugin_1.QuotationsPlugin.getEvalState();
        const n = (0, vendure_licence_sdk_1.licenceLifecycleNotice)((0, vendure_licence_sdk_1.describeLicence)(licence), evalState, PLUGIN_ID);
        return res.json({
            tier: this.tier(),
            notice: n ? { kind: n.kind, message: n.message, daysLeft: n.daysLeft } : null,
            stats: await this.service.widgetStats(),
            route: '/extensions/quotations',
        });
    }
    async licenceStatus(ctx, res) {
        return this.meta(ctx, res);
    }
    /** Admin-UI licence activation: verify + persist a key at runtime. */
    async licenceActivate(ctx, res, body) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        const key = String((body === null || body === void 0 ? void 0 : body.key) || '').trim();
        if (!key)
            return res.status(400).json({ ok: false, message: 'Paste a licence key first' });
        const status = plugin_1.QuotationsPlugin.activateRuntimeLicence(key);
        if (!status.valid)
            return res.status(400).json({ ok: false, message: status.message });
        await this.service.storeLicenceKey(key);
        return res.json({ ok: true, message: status.message });
    }
    async licenceDeactivate(ctx, res) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        await this.service.clearStoredLicenceKey();
        plugin_1.QuotationsPlugin.deactivateRuntimeLicence();
        return res.json({ ok: true });
    }
    /** Buy-from-admin: mint a claim token and return the HULO buy-page
     *  URL. Once checkout completes the licence server binds the claim to
     *  the minted key and `licence/claim-status` installs it — no email
     *  round-trip, no .env edit, no restart. */
    async licencePurchaseLink(ctx, res, body) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        const plan = (['monthly', 'annual', 'lifetime'].includes(String(body === null || body === void 0 ? void 0 : body.plan)) ? String(body.plan) : 'annual');
        try {
            const r = await this.purchaseClaimClient().createPurchaseLink(plan, String((body === null || body === void 0 ? void 0 : body.email) || '').trim() || undefined);
            return res.json({ url: r.url, state: 'pending' });
        }
        catch (e) {
            return res.status(500).json({ message: (e === null || e === void 0 ? void 0 : e.message) || 'Could not start the purchase — try again shortly.' });
        }
    }
    /** Poll target for the admin page while a purchase is pending; with
     *  `?check=1` it asks the licence server right now and installs the
     *  key if it is ready. Installed claims are re-checked daily so a
     *  renewed subscription key lands automatically too. */
    async licenceClaimStatus(ctx, res, check) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const client = this.purchaseClaimClient();
        const st = check ? await client.checkNow() : await client.status();
        return res.json({ ...st, licensed: plugin_1.QuotationsPlugin.isLicensed() });
    }
    /** Stripe billing portal (update card, cancel, switch plan) for the
     *  subscription behind this install's licence. Ownership is proven by
     *  the buy-from-admin claim or by the stored licence key itself. */
    async licencePortalLink(ctx, res) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        let storedKey = null;
        try {
            storedKey = await this.service.loadStoredLicenceKey();
        }
        catch {
            storedKey = null;
        }
        const url = await this.purchaseClaimClient().billingPortalUrl(storedKey);
        if (!url)
            return res.status(404).json({ message: 'No billing portal is available for this licence (lifetime and master licences have nothing to manage; for a key set via the environment, reply to your receipt email for a portal link).' });
        return res.json({ url });
    }
    /** Buy-from-admin auto-install client (hooks live here so the service
     *  never has to import the plugin class). */
    purchaseClaimClient() {
        return this.service.initPurchaseClaim({
            packageName: plugin_1.QuotationsPlugin.getPackageName(),
            instanceId: () => (0, vendure_licence_sdk_1.evalInstanceId)(),
            onLicence: async (key) => {
                const status = plugin_1.QuotationsPlugin.activateRuntimeLicence(key);
                if (!status.valid)
                    return false;
                await this.service.storeLicenceKey(key);
                return true;
            },
        });
    }
    async onApplicationBootstrap() {
        await this.purchaseClaimClient().resume().catch(() => undefined);
    }
    /** One-click in-app update (installs a registry-verified version). */
    async updateRun(ctx, res, body) {
        var _a;
        if (denyUnlessInstallAdmin(ctx, res, 'superadmin'))
            return;
        const updater = plugin_1.QuotationsPlugin.getUpdateChecker();
        const target = String((body === null || body === void 0 ? void 0 : body.version) || ((_a = updater === null || updater === void 0 ? void 0 : updater.getStatus()) === null || _a === void 0 ? void 0 : _a.latest) || '').trim();
        if (!target)
            return res.status(400).json({ ok: false, message: 'No target version known yet — the registry check runs daily; try again shortly.' });
        const result = await (0, vendure_licence_sdk_1.performSelfUpdate)({ packageName: plugin_1.QuotationsPlugin.getPackageName(), targetVersion: target });
        return res.status(result.ok ? 200 : 400).json(result);
    }
    /** Opt-in evaluation reminder lead — forwarded to the licence server. */
    async evalRemindMe(ctx, res, body) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        const email = String((body === null || body === void 0 ? void 0 : body.email) || '').trim();
        const instanceId = plugin_1.QuotationsPlugin.getEvalInstanceId();
        if (!email || !instanceId)
            return res.status(400).json({ error: 'bad-request' });
        try {
            const base = (process.env.HULO_LICENCE_EVAL_URL || 'https://elite.charity/licence/eval/register').replace(/\/register$/, '');
            const resp = await fetch(`${base}/lead`, {
                method: 'POST',
                signal: AbortSignal.timeout(8000),
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ plugin: plugin_1.QuotationsPlugin.getPackageName(), instanceId, email }),
            });
            if (!resp.ok)
                return res.status(502).json({ error: 'upstream', status: resp.status });
            // Remembered as the weekly report's last-resort recipient.
            await this.service.prefs.set('eval.leadEmail', email.toLowerCase());
            return res.json({ ok: true });
        }
        catch (e) {
            return res.status(502).json({ error: e.message });
        }
    }
    // ── Admin: config ──────────────────────────────────────────────────
    async getConfig(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const scope = channelScope(ctx);
        const all = await this.service.getAllConfigs();
        return res.json(scope ? all.filter(c => scope.includes(Number(c.channelId))) : all);
    }
    async saveConfig(ctx, res, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (!(body === null || body === void 0 ? void 0 : body.channelId))
            return res.status(400).json({ error: 'channelId required' });
        if (!scopedChannelFilter(ctx, body.channelId, true))
            return res.status(403).json({ error: 'forbidden' });
        await this.service.saveConfig(body);
        return res.json({ ok: true });
    }
    // ── Admin: quotes ──────────────────────────────────────────────────
    async list(ctx, res, query) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const channelId = scopedChannelFilter(ctx, query.channelId || null);
        if (channelId === undefined)
            return res.status(403).json({ error: 'forbidden' });
        return res.json(await this.service.listQuotes(channelId, { status: query.status, search: query.q, page: Number(query.page) || 1, perPage: Number(query.perPage) || 25 }));
    }
    async get(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        if (await this.denyQuote(ctx, res, id, false))
            return;
        const q = await this.service.getQuote(Number(id));
        if (!q)
            return res.status(404).json({ error: 'not-found' });
        return res.json({ ...q, publicUrl: this.service.quoteUrl(q.token) });
    }
    async create(ctx, res, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        const channelId = scopedChannelFilter(ctx, Number(body === null || body === void 0 ? void 0 : body.channelId) || (channelScope(ctx, true) ? null : 1), true);
        if (!channelId)
            return res.status(403).json({ error: 'forbidden' });
        try {
            const q = await this.service.createQuote(channelId, body, this.actor(ctx));
            return res.json(q);
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    async update(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            return res.json(await this.service.updateQuote(Number(id), body, this.actor(ctx)));
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    async remove(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            await this.service.deleteQuote(Number(id));
            return res.json({ ok: true });
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    async cancel(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            return res.json(await this.service.cancelQuote(Number(id), this.actor(ctx)));
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    async duplicate(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            return res.json(await this.service.duplicateQuote(Number(id), this.actor(ctx), !!(body === null || body === void 0 ? void 0 : body.asRevision)));
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    /** Send (or re-send) the quote email. Free. */
    async send(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        const result = await this.service.sendQuote(Number(id), await this.actorLabel(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }
    /** The store shared the quote itself: open it for the customer without e-mailing. Free. */
    async markSent(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        const result = await this.service.markSent(Number(id), await this.actorLabel(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }
    /** Convert an accepted quote to a draft order from the admin. Premium-gated (the pay link converts on its own, free). */
    async convert(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        if (denyUnlessPremium(res, 'Converting quotes to draft orders from the admin'))
            return;
        const result = await this.service.convertToDraftOrder(ctx, Number(id), this.actor(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }
    async stats(ctx, res, channelId) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const ch = scopedChannelFilter(ctx, channelId || null);
        if (ch === undefined)
            return res.status(403).json({ error: 'forbidden' });
        return res.json(await this.service.stats(ch));
    }
    async staff(ctx, res, q) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        return res.json(await this.service.searchStaff(String(q || '')));
    }
    /** The signed-in administrator — default identity for "send as". */
    async staffMe(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)) : null;
        return res.json(me || {});
    }
    async customers(ctx, res, q) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        // A channel-scoped administrator only finds the customers of their own channel.
        const scope = channelScope(ctx);
        return res.json(await this.service.searchCustomers(String(q || ''), scope ? scope[0] : null));
    }
    /** Send the quote email to a staff address for checking. Free. */
    async testSend(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        const to = String((body === null || body === void 0 ? void 0 : body.to) || '').trim();
        if (!/.+@.+\..+/.test(to))
            return res.status(400).json({ ok: false, reason: 'A valid email address is required' });
        const result = await this.service.testSend(Number(id), to);
        return res.status(result.ok ? 200 : 400).json(result);
    }
    /** Rendered customer email for the preview pane. */
    async preview(ctx, res, id) {
        (0, no_store_1.noStore)(res);
        if (denyUnlessAdmin(ctx, res, false))
            return;
        if (await this.denyQuote(ctx, res, id, false))
            return;
        const result = await this.service.previewEmail(Number(id));
        if (!result.ok)
            return res.status(404).json(result);
        return res.type('html').send(result.html);
    }
    async extend(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            return res.json(await this.service.extendValidity(Number(id), Number(body === null || body === void 0 ? void 0 : body.days) || 30, this.actor(ctx)));
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    /** The customer's PO and VAT numbers, in any state (they are not part of what the customer accepts). Free. */
    async references(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            return res.json(await this.service.setReferences(Number(id), { poNumber: body === null || body === void 0 ? void 0 : body.poNumber, customerVatNumber: body === null || body === void 0 ? void 0 : body.customerVatNumber }, this.actor(ctx)));
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    async comment(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            return res.json(await this.service.addComment(Number(id), String((body === null || body === void 0 ? void 0 : body.text) || ''), this.actor(ctx)));
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    async variants(ctx, res, channelId, q) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const ch = scopedChannelFilter(ctx, Number(channelId) || (channelScope(ctx) ? null : 1));
        if (!ch)
            return res.status(403).json({ error: 'forbidden' });
        return res.json(await this.service.searchVariants(ch, String(q || '')));
    }
    // ── Admin: staff preview, PDF, 12-month report (free) ───────────────
    /** The customer page as the customer sees it; not an opening, the accept form switched off. */
    async staffPreview(ctx, res, id) {
        (0, no_store_1.noStore)(res);
        if (denyUnlessAdmin(ctx, res, false))
            return;
        if (await this.denyQuote(ctx, res, id, false))
            return;
        const html = await this.service.staffPreviewHtml(Number(id));
        if (!html)
            return res.status(404).json({ error: 'not-found' });
        return res.type('html').send(html);
    }
    async adminPdf(ctx, res, id) {
        (0, no_store_1.noStore)(res);
        if (denyUnlessAdmin(ctx, res, false))
            return;
        if (await this.denyQuote(ctx, res, id, false))
            return;
        const out = await this.service.quotePdf(Number(id));
        if (!out)
            return res.status(404).json({ error: 'not-found' });
        res.setHeader('Content-Disposition', `inline; filename="${out.filename}"`);
        return res.type('application/pdf').send(out.pdf);
    }
    async monthly(ctx, res, channelId) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const ch = scopedChannelFilter(ctx, channelId || null);
        if (ch === undefined)
            return res.status(403).json({ error: 'forbidden' });
        return res.json(await this.service.monthlyReport(ch));
    }
    // ── Admin: sales reports (premium) ──────────────────────────────────
    async sales(ctx, res, from, to) {
        if (denyUnlessInstallAdmin(ctx, res, false))
            return;
        try {
            const r = pro_service_1.QuotationProService.range(from, to);
            return res.json({
                from: r.fromDay, to: r.toDay,
                byStaff: await this.pro.reportByStaff(r.from, r.to),
                bySource: await this.pro.reportBySource(r.from, r.to),
            });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async salesCsv(ctx, res, from, to) {
        (0, no_store_1.noStore)(res);
        if (denyUnlessInstallAdmin(ctx, res, false))
            return;
        try {
            const r = pro_service_1.QuotationProService.range(from, to);
            const csv = await this.pro.reportCsv(r.from, r.to);
            res.setHeader('Content-Disposition', `attachment; filename="quotes-${r.fromDay}-to-${r.toDay}.csv"`);
            return res.type('text/csv; charset=utf-8').send(csv);
        }
        catch (e) {
            return fail(res, e);
        }
    }
    // ── Admin: premium settings (approvals, deposits, follow-ups, webhooks) ──
    async proSettings(ctx, res) {
        var _a;
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const settings = await this.pro.settings();
        // The webhook signing secret is install-wide: only for default-channel administrators who can change settings.
        const canWrite = ctx.userHasPermissions([core_1.Permission.UpdateSettings]) && channelScope(ctx, true) === null;
        return res.json({
            settings, premium: plugin_1.QuotationsPlugin.hasPremiumAccess(), webhookEvents: pro_settings_1.WEBHOOK_EVENTS,
            // The signing secret is shown to administrators who can change settings only.
            webhookSecret: canWrite && settings.webhooks.length ? await this.pro.webhookSecret() : null,
            payLinks: { available: this.payments.available(), source: ((_a = this.payments.payLinkProvider()) === null || _a === void 0 ? void 0 : _a.source) || null },
        });
    }
    async saveProSettings(ctx, res, body) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        try {
            const r = await this.pro.saveSettings(body || {});
            return res.json({ ok: r.errors.length === 0, settings: r.settings, errors: r.errors });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    // ── Admin: templates (premium) ──────────────────────────────────────
    async templates(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        return res.json({ items: await this.pro.listTemplates(), premium: plugin_1.QuotationsPlugin.hasPremiumAccess() });
    }
    async saveTemplate(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            return res.json(await this.pro.saveTemplateFromQuote(Number(id), String((body === null || body === void 0 ? void 0 : body.name) || ''), await this.actorLabel(ctx)));
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async quoteFromTemplate(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        try {
            const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)) : null;
            const channelId = scopedChannelFilter(ctx, Number(body === null || body === void 0 ? void 0 : body.channelId) || (channelScope(ctx, true) ? null : 1), true);
            if (!channelId)
                return res.status(403).json({ error: 'forbidden' });
            return res.json(await this.pro.quoteFromTemplate(Number(id), channelId, await this.actorLabel(ctx), me || {}));
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async renameTemplate(ctx, res, id, body) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        try {
            await this.pro.renameTemplate(Number(id), String((body === null || body === void 0 ? void 0 : body.name) || ''));
            return res.json({ ok: true });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async deleteTemplate(ctx, res, id) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        try {
            await this.pro.deleteTemplate(Number(id));
            return res.json({ ok: true });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    // ── Admin: discount approval (premium) ──────────────────────────────
    async approval(ctx, res, id) {
        var _a;
        if (denyUnlessAdmin(ctx, res, false))
            return;
        if (await this.denyQuote(ctx, res, id, false))
            return;
        try {
            const info = await this.pro.approvalInfo(Number(id));
            const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)) : null;
            const q = await this.service.getQuote(Number(id));
            const decide = (0, approvals_1.canDecide)({
                approverEmail: (me === null || me === void 0 ? void 0 : me.email) || '', isSuperAdmin: ctx.userHasPermissions([core_1.Permission.SuperAdmin]),
                settings: await this.pro.settings(), preparerEmail: (q === null || q === void 0 ? void 0 : q.preparedByEmail) || ((_a = info.row) === null || _a === void 0 ? void 0 : _a.requestedBy) || '',
            });
            return res.json({ ...info, canDecide: decide.ok, cannotDecideReason: decide.ok ? null : decide.reason });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async requestApproval(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            await this.pro.requestApproval(Number(id), await this.actorLabel(ctx));
            return res.json({ ok: true });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async decideApproval(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)) : null;
            if (!(me === null || me === void 0 ? void 0 : me.email))
                return res.status(403).json({ error: 'You are not an approver for discount approval.' });
            await this.pro.decideApproval(Number(id), (body === null || body === void 0 ? void 0 : body.decision) === 'approve', String((body === null || body === void 0 ? void 0 : body.comment) || ''), { email: me.email, name: me.name, isSuperAdmin: ctx.userHasPermissions([core_1.Permission.SuperAdmin]) });
            return res.json({ ok: true });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async pendingApprovals(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const scope = channelScope(ctx);
        const items = await this.pro.pendingApprovals();
        return res.json({ items: scope ? items.filter((i) => scope.includes(Number(i.channelId))) : items });
    }
    // ── Admin: webhooks (premium) ───────────────────────────────────────
    async webhookLog(ctx, res) {
        if (denyUnlessInstallAdmin(ctx, res, false))
            return;
        return res.json({ items: await this.pro.webhookLog(100) });
    }
    async webhookTest(ctx, res, hookId) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        try {
            const row = await this.pro.testWebhook(String(hookId));
            if (!row)
                return res.status(404).json({ error: 'Webhook not found' });
            return res.json(row);
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async webhookRetry(ctx, res, id) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        try {
            return res.json({ ok: await this.pro.retryWebhook(Number(id)) });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async webhookSecret(ctx, res) {
        if (denyUnlessInstallAdmin(ctx, res, true))
            return;
        try {
            return res.json({ secret: await this.pro.regenerateWebhookSecret() });
        }
        catch (e) {
            return fail(res, e);
        }
    }
    // ── Admin: pay links (free) and deposits (premium) ──────────────────
    async payment(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        if (await this.denyQuote(ctx, res, id, false))
            return;
        try {
            return res.json(await this.payments.adminInfo(Number(id)));
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async payLink(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        const r = await this.payments.createPayLink(Number(id), await this.actorLabel(ctx), { email: !!(body === null || body === void 0 ? void 0 : body.email) });
        return res.status(r.ok ? 200 : 400).json(r);
    }
    async payLinkEmail(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        const r = await this.payments.emailPayLink(Number(id), await this.actorLabel(ctx));
        return res.status(r.ok ? 200 : 400).json(r);
    }
    async deposit(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        try {
            await this.payments.setDepositOverride(Number(id), String((body === null || body === void 0 ? void 0 : body.mode) || ''), body === null || body === void 0 ? void 0 : body.pct);
            return res.json(await this.payments.adminInfo(Number(id)));
        }
        catch (e) {
            return fail(res, e);
        }
    }
    async balance(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (await this.denyQuote(ctx, res, id, true))
            return;
        const r = await this.payments.createBalance(Number(id), await this.actorLabel(ctx), { email: !!(body === null || body === void 0 ? void 0 : body.email) });
        return res.status(r.ok ? 200 : 400).json(r);
    }
    /** True (and a 404 sent) when quote `id` is outside the caller's channels. */
    async denyQuote(ctx, res, id, write) {
        const scope = channelScope(ctx, write);
        if (!scope)
            return false;
        const q = await this.service.getQuote(Number(id)).catch(() => null);
        if (q && scope.includes(Number(q.channelId)))
            return false;
        res.status(404).json({ error: 'not-found' });
        return true;
    }
    actor(ctx) {
        return String(ctx.activeUserId || 'admin');
    }
    /** The administrator's e-mail address for the trail (falls back to the user id). */
    async actorLabel(ctx) {
        const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)).catch(() => null) : null;
        return (me === null || me === void 0 ? void 0 : me.email) || this.actor(ctx);
    }
};
exports.QuotationController = QuotationController;
__decorate([
    (0, common_1.Get)('quote/:token'),
    __param(0, (0, common_1.Req)()),
    __param(1, (0, common_1.Param)('token')),
    __param(2, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "publicQuote", null);
__decorate([
    (0, common_1.Get)('quote/:token/pdf'),
    __param(0, (0, common_1.Req)()),
    __param(1, (0, common_1.Param)('token')),
    __param(2, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "publicPdf", null);
__decorate([
    (0, common_1.Get)('my'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "myQuotes", null);
__decorate([
    (0, common_1.Post)('quote/:token'),
    __param(0, (0, common_1.Req)()),
    __param(1, (0, common_1.Param)('token')),
    __param(2, (0, common_1.Body)()),
    __param(3, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "publicRespond", null);
__decorate([
    (0, common_1.Post)('request'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Req)()),
    __param(2, (0, common_1.Body)()),
    __param(3, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "publicRequest", null);
__decorate([
    (0, common_1.Get)('meta'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "meta", null);
__decorate([
    (0, common_1.Get)('setup'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "setup", null);
__decorate([
    (0, common_1.Post)('setup/dismiss'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "setupDismiss", null);
__decorate([
    (0, common_1.Get)('digest/settings'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "digestSettings", null);
__decorate([
    (0, common_1.Post)('digest/settings'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "digestUpdate", null);
__decorate([
    (0, common_1.Post)('digest/send-test'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "digestSendTest", null);
__decorate([
    (0, common_1.Get)('digest/preview'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "digestPreview", null);
__decorate([
    (0, common_1.Get)('widget'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "widget", null);
__decorate([
    (0, common_1.Get)('licence/status'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "licenceStatus", null);
__decorate([
    (0, common_1.Post)('licence/activate'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "licenceActivate", null);
__decorate([
    (0, common_1.Post)('licence/deactivate'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "licenceDeactivate", null);
__decorate([
    (0, common_1.Post)('licence/purchase-link'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "licencePurchaseLink", null);
__decorate([
    (0, common_1.Get)('licence/claim-status'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)('check')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "licenceClaimStatus", null);
__decorate([
    (0, common_1.Post)('licence/portal-link'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "licencePortalLink", null);
__decorate([
    (0, common_1.Post)('update/run'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "updateRun", null);
__decorate([
    (0, common_1.Post)('eval/remind-me'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "evalRemindMe", null);
__decorate([
    (0, common_1.Get)('config'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "getConfig", null);
__decorate([
    (0, common_1.Post)('config'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "saveConfig", null);
__decorate([
    (0, common_1.Get)('quotes'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "list", null);
__decorate([
    (0, common_1.Get)('quotes/:id'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "get", null);
__decorate([
    (0, common_1.Post)('quotes'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "create", null);
__decorate([
    (0, common_1.Put)('quotes/:id'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "update", null);
__decorate([
    (0, common_1.Delete)('quotes/:id'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "remove", null);
__decorate([
    (0, common_1.Post)('quotes/:id/cancel'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "cancel", null);
__decorate([
    (0, common_1.Post)('quotes/:id/duplicate'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "duplicate", null);
__decorate([
    (0, common_1.Post)('quotes/:id/send'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "send", null);
__decorate([
    (0, common_1.Post)('quotes/:id/mark-sent'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "markSent", null);
__decorate([
    (0, common_1.Post)('quotes/:id/convert'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "convert", null);
__decorate([
    (0, common_1.Get)('stats'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)('channelId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "stats", null);
__decorate([
    (0, common_1.Get)('staff/search'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)('q')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "staff", null);
__decorate([
    (0, common_1.Get)('staff/me'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "staffMe", null);
__decorate([
    (0, common_1.Get)('customers/search'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)('q')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "customers", null);
__decorate([
    (0, common_1.Post)('quotes/:id/test-send'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "testSend", null);
__decorate([
    (0, common_1.Get)('quotes/:id/preview'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "preview", null);
__decorate([
    (0, common_1.Post)('quotes/:id/extend'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "extend", null);
__decorate([
    (0, common_1.Post)('quotes/:id/references'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "references", null);
__decorate([
    (0, common_1.Post)('quotes/:id/comment'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "comment", null);
__decorate([
    (0, common_1.Get)('variants/search'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)('channelId')),
    __param(3, (0, common_1.Query)('q')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "variants", null);
__decorate([
    (0, common_1.Get)('quotes/:id/page'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "staffPreview", null);
__decorate([
    (0, common_1.Get)('quotes/:id/pdf'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "adminPdf", null);
__decorate([
    (0, common_1.Get)('reports/monthly'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)('channelId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "monthly", null);
__decorate([
    (0, common_1.Get)('reports/sales'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)('from')),
    __param(3, (0, common_1.Query)('to')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "sales", null);
__decorate([
    (0, common_1.Get)('reports/sales-csv'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Query)('from')),
    __param(3, (0, common_1.Query)('to')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "salesCsv", null);
__decorate([
    (0, common_1.Get)('pro/settings'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "proSettings", null);
__decorate([
    (0, common_1.Post)('pro/settings'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "saveProSettings", null);
__decorate([
    (0, common_1.Get)('templates'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "templates", null);
__decorate([
    (0, common_1.Post)('quotes/:id/save-template'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "saveTemplate", null);
__decorate([
    (0, common_1.Post)('templates/:id/new-quote'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "quoteFromTemplate", null);
__decorate([
    (0, common_1.Put)('templates/:id'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "renameTemplate", null);
__decorate([
    (0, common_1.Delete)('templates/:id'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "deleteTemplate", null);
__decorate([
    (0, common_1.Get)('quotes/:id/approval'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "approval", null);
__decorate([
    (0, common_1.Post)('quotes/:id/approval/request'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "requestApproval", null);
__decorate([
    (0, common_1.Post)('quotes/:id/approval/decide'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "decideApproval", null);
__decorate([
    (0, common_1.Get)('approvals/pending'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "pendingApprovals", null);
__decorate([
    (0, common_1.Get)('webhooks/log'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "webhookLog", null);
__decorate([
    (0, common_1.Post)('webhooks/:hookId/test'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('hookId')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "webhookTest", null);
__decorate([
    (0, common_1.Post)('webhooks/log/:id/retry'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "webhookRetry", null);
__decorate([
    (0, common_1.Post)('webhooks/secret/regenerate'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "webhookSecret", null);
__decorate([
    (0, common_1.Get)('quotes/:id/payment'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "payment", null);
__decorate([
    (0, common_1.Post)('quotes/:id/pay-link'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "payLink", null);
__decorate([
    (0, common_1.Post)('quotes/:id/pay-link/email'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "payLinkEmail", null);
__decorate([
    (0, common_1.Post)('quotes/:id/deposit'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "deposit", null);
__decorate([
    (0, common_1.Post)('quotes/:id/balance'),
    __param(0, (0, core_1.Ctx)()),
    __param(1, (0, common_1.Res)()),
    __param(2, (0, common_1.Param)('id')),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [core_1.RequestContext, Object, String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "balance", null);
exports.QuotationController = QuotationController = __decorate([
    (0, common_1.Controller)('quotations'),
    __metadata("design:paramtypes", [quotation_service_1.QuotationService, pro_service_1.QuotationProService, payment_service_1.QuotationPaymentService])
], QuotationController);
//# sourceMappingURL=quotation.controller.js.map