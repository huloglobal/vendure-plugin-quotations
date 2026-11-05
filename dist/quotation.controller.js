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
const common_1 = require("@nestjs/common");
const core_1 = require("@vendure/core");
const vendure_licence_sdk_1 = require("@huloglobal/vendure-licence-sdk");
const no_store_1 = require("./no-store");
const quotation_service_1 = require("./quotation.service");
const plugin_1 = require("./plugin");
const templates_1 = require("./templates");
const PLUGIN_ID = 'vendure-plugin-quotations';
const BUY_URL = `https://elite.charity/licence/buy/${PLUGIN_ID}`;
function denyUnlessAdmin(ctx, res, write) {
    const needed = write ? [core_1.Permission.UpdateSettings] : [core_1.Permission.ReadSettings];
    if (!ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}
/** Premium = licensed OR inside the 14-day evaluation. */
function denyUnlessPremium(res) {
    if (plugin_1.QuotationsPlugin.hasPremiumAccess())
        return false;
    res.status(402).json({
        error: 'licence-required',
        message: 'Sending, chasers and order conversion need a licence (or the 14-day evaluation). Drafting and previewing stay free.',
        buyUrl: BUY_URL,
    });
    return true;
}
let QuotationController = class QuotationController {
    constructor(service) {
        this.service = service;
    }
    // ── Public: the customer quote page ────────────────────────────────
    async publicQuote(token, res) {
        (0, no_store_1.noStore)(res);
        const q = await this.service.markViewed(String(token || ''));
        if (!q || q.status === 'draft' || q.status === 'requested')
            return res.status(404).type('html').send(this.notFoundHtml());
        const cfg = await this.service.getConfig(q.channelId);
        return res.type('html').send((0, templates_1.renderQuotePage)(q, cfg));
    }
    async publicRespond(token, body, res) {
        (0, no_store_1.noStore)(res);
        const action = (body === null || body === void 0 ? void 0 : body.action) === 'decline' ? 'decline' : 'accept';
        const result = await this.service.respond(String(token || ''), action, String((body === null || body === void 0 ? void 0 : body.name) || ''), String((body === null || body === void 0 ? void 0 : body.comment) || ''), String((body === null || body === void 0 ? void 0 : body.v) || ''));
        const q = result.quote || (await this.service.getQuoteByToken(String(token || '')));
        if (!q)
            return res.status(404).type('html').send(this.notFoundHtml());
        const cfg = await this.service.getConfig(q.channelId);
        return res.type('html').send((0, templates_1.renderQuotePage)(q, cfg, {
            message: result.ok
                ? (action === 'accept' ? 'Thank you — your acceptance has been recorded.' : 'Thanks for letting us know.')
                : result.reason,
            done: result.ok,
        }));
    }
    // ── Public: customer-initiated quote requests ───────────────────────
    /** Storefronts POST here (JSON). Channel from the `vendure-token` header
     *  or `channelToken` in the body; falls back to the default channel. */
    async publicRequest(req, body, res) {
        var _a;
        const token = String(req.headers['vendure-token'] || (body === null || body === void 0 ? void 0 : body.channelToken) || '');
        const channelId = await this.service.channelIdForToken(token);
        // req.ip is already the client address (the host trusts its proxy); a header any client can set is not.
        const clientKey = req.ip || String((body === null || body === void 0 ? void 0 : body.email) || '');
        try {
            const result = await this.service.createRequest(channelId, body || {}, clientKey);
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
        });
    }
    tier() {
        var _a;
        return plugin_1.QuotationsPlugin.isLicensed() ? 'paid' : (((_a = plugin_1.QuotationsPlugin.getEvalState()) === null || _a === void 0 ? void 0 : _a.active) ? 'trial' : 'free');
    }
    // ── Admin: set-up checklist, weekly report, dashboard widget ───────
    async setup(ctx, res) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        return res.json(await this.service.setupChecklist());
    }
    /** Dismiss an optional checklist item (only the ones marked dismissible). */
    async setupDismiss(ctx, res, body) {
        if (denyUnlessAdmin(ctx, res, true))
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
        return res.json(await d.settings());
    }
    async digestUpdate(ctx, res, body) {
        var _a;
        if (denyUnlessAdmin(ctx, res, true))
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
            return res.json(await d.updateSettings(patch));
        }
        catch (e) {
            return res.status(400).json({ message: (e === null || e === void 0 ? void 0 : e.message) || 'Invalid settings' });
        }
    }
    /** Send the week-to-date report now (does not move the weekly clock). */
    async digestSendTest(ctx, res, body) {
        if (denyUnlessAdmin(ctx, res, true))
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
        if (denyUnlessAdmin(ctx, res, false))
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
        if (denyUnlessAdmin(ctx, res, true))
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
        if (denyUnlessAdmin(ctx, res, true))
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
        if (denyUnlessAdmin(ctx, res, true))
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
        if (denyUnlessAdmin(ctx, res, true))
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
        if (denyUnlessAdmin(ctx, res, true))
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
        if (denyUnlessAdmin(ctx, res, true))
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
        return res.json(await this.service.getAllConfigs());
    }
    async saveConfig(ctx, res, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (!(body === null || body === void 0 ? void 0 : body.channelId))
            return res.status(400).json({ error: 'channelId required' });
        await this.service.saveConfig(body);
        return res.json({ ok: true });
    }
    // ── Admin: quotes ──────────────────────────────────────────────────
    async list(ctx, res, query) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        return res.json(await this.service.listQuotes(query.channelId ? Number(query.channelId) : null, { status: query.status, search: query.q, page: Number(query.page) || 1, perPage: Number(query.perPage) || 25 }));
    }
    async get(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        const q = await this.service.getQuote(Number(id));
        if (!q)
            return res.status(404).json({ error: 'not-found' });
        return res.json({ ...q, publicUrl: this.service.quoteUrl(q.token) });
    }
    async create(ctx, res, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        try {
            const q = await this.service.createQuote(Number(body === null || body === void 0 ? void 0 : body.channelId) || 1, body, this.actor(ctx));
            return res.json(q);
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    async update(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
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
        try {
            return res.json(await this.service.duplicateQuote(Number(id), this.actor(ctx), !!(body === null || body === void 0 ? void 0 : body.asRevision)));
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    /** Send (or re-send) the quote email. Premium-gated. */
    async send(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (denyUnlessPremium(res))
            return;
        const result = await this.service.sendQuote(Number(id), this.actor(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }
    /** Convert an accepted quote to a draft order. Premium-gated. */
    async convert(ctx, res, id) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (denyUnlessPremium(res))
            return;
        const result = await this.service.convertToDraftOrder(ctx, Number(id), this.actor(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }
    async stats(ctx, res, channelId) {
        if (denyUnlessAdmin(ctx, res, false))
            return;
        return res.json(await this.service.stats(channelId ? Number(channelId) : null));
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
        return res.json(await this.service.searchCustomers(String(q || '')));
    }
    /** Send the quote email to a staff address for checking. Premium-gated
     *  like real sending (it exercises the same SMTP path). */
    async testSend(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        if (denyUnlessPremium(res))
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
        const result = await this.service.previewEmail(Number(id));
        if (!result.ok)
            return res.status(404).json(result);
        return res.type('html').send(result.html);
    }
    async extend(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
            return;
        try {
            return res.json(await this.service.extendValidity(Number(id), Number(body === null || body === void 0 ? void 0 : body.days) || 30, this.actor(ctx)));
        }
        catch (e) {
            return res.status(400).json({ error: e.message });
        }
    }
    async comment(ctx, res, id, body) {
        if (denyUnlessAdmin(ctx, res, true))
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
        return res.json(await this.service.searchVariants(Number(channelId) || 1, String(q || '')));
    }
    actor(ctx) {
        return String(ctx.activeUserId || 'admin');
    }
};
exports.QuotationController = QuotationController;
__decorate([
    (0, common_1.Get)('quote/:token'),
    __param(0, (0, common_1.Param)('token')),
    __param(1, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [String, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "publicQuote", null);
__decorate([
    (0, common_1.Post)('quote/:token'),
    __param(0, (0, common_1.Param)('token')),
    __param(1, (0, common_1.Body)()),
    __param(2, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [String, Object, Object]),
    __metadata("design:returntype", Promise)
], QuotationController.prototype, "publicRespond", null);
__decorate([
    (0, common_1.Post)('request'),
    __param(0, (0, common_1.Req)()),
    __param(1, (0, common_1.Body)()),
    __param(2, (0, common_1.Res)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object, Object]),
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
exports.QuotationController = QuotationController = __decorate([
    (0, common_1.Controller)('quotations'),
    __metadata("design:paramtypes", [quotation_service_1.QuotationService])
], QuotationController);
//# sourceMappingURL=quotation.controller.js.map