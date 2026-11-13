import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Ctx, Permission, RequestContext } from '@vendure/core';
import { performSelfUpdate, selfUpdateEnv, evalInstanceId, describeLicence, licenceLifecycleNotice, isAdminApiSession } from '@huloglobal/vendure-licence-sdk';

import { noStore } from './no-store';
import { QuotationService, PREMIUM_FEATURES } from './quotation.service';
import { QuotationsPlugin } from './plugin';
import { renderQuotePage } from './templates';

const PLUGIN_ID = 'vendure-plugin-quotations';
const BUY_URL = `https://elite.charity/licence/buy/${PLUGIN_ID}`;

function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean): boolean {
    const needed = write ? [Permission.UpdateSettings] : [Permission.ReadSettings];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) { res.status(403).json({ error: 'forbidden' }); return true; }
    return false;
}

/** Premium = licensed OR inside the 14-day evaluation. */
function denyUnlessPremium(res: Response): boolean {
    if (QuotationsPlugin.hasPremiumAccess()) return false;
    res.status(402).json({
        error: 'licence-required',
        message: 'Sending, chasers and order conversion need a licence (or the 14-day evaluation). Drafting and previewing stay free.',
        buyUrl: BUY_URL,
    });
    return true;
}

@Controller('quotations')
export class QuotationController {
    constructor(private service: QuotationService) {}

    // ── Public: the customer quote page ────────────────────────────────
    @Get('quote/:token')
    async publicQuote(@Param('token') token: string, @Res() res: Response) {
        noStore(res);
        const q = await this.service.markViewed(String(token || ''));
        if (!q || q.status === 'draft' || q.status === 'requested') return res.status(404).type('html').send(this.notFoundHtml());
        const cfg = await this.service.getConfig(q.channelId);
        return res.type('html').send(renderQuotePage(q, cfg));
    }

    @Post('quote/:token')
    async publicRespond(@Param('token') token: string, @Body() body: any, @Res() res: Response) {
        noStore(res);
        const action = body?.action === 'decline' ? 'decline' : 'accept';
        const result = await this.service.respond(String(token || ''), action, String(body?.name || ''), String(body?.comment || ''), String(body?.v || ''));
        const q = result.quote || (await this.service.getQuoteByToken(String(token || '')));
        if (!q) return res.status(404).type('html').send(this.notFoundHtml());
        const cfg = await this.service.getConfig(q.channelId);
        return res.type('html').send(renderQuotePage(q, cfg, {
            message: result.ok
                ? (action === 'accept' ? 'Thank you — your acceptance has been recorded.' : 'Thanks for letting us know.')
                : result.reason,
            done: result.ok,
        }));
    }

    // ── Public: customer-initiated quote requests ───────────────────────
    /** Storefronts POST here (JSON). Channel from the `vendure-token` header
     *  or `channelToken` in the body; falls back to the default channel. */
    @Post('request')
    async publicRequest(@Req() req: Request, @Body() body: any, @Res() res: Response) {
        const token = String(req.headers['vendure-token'] || body?.channelToken || '');
        const channelId = await this.service.channelIdForToken(token);
        // req.ip is already the client address (the host trusts its proxy); a header any client can set is not.
        const clientKey = req.ip || String(body?.email || '');
        try {
            const result = await this.service.createRequest(channelId, body || {}, clientKey);
            if (!result.ok) return res.status(result.reason?.startsWith('Too many') ? 429 : 400).json({ ok: false, message: result.reason });
            return res.status(200).json({ ok: true, reference: result.reference, message: result.reference ? `Thanks — your request ${result.reference} is with our team.` : 'Thanks — your request is with our team.' });
        } catch (e: any) {
            return res.status(500).json({ ok: false, message: 'Could not record the request right now — please try again shortly.' });
        }
    }

    private notFoundHtml(): string {
        return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<div style="font-family:Arial,sans-serif;max-width:520px;margin:60px auto;padding:24px;text-align:center;color:#0f172a">
<h1 style="font-size:22px">Quotation not found</h1>
<p style="color:#475569;line-height:1.6">This quotation link is invalid or has been withdrawn. Reply to the email it arrived in and we'll send a fresh one.</p></div>`;
    }

    // ── Admin: meta / licence / update ─────────────────────────────────
    @Get('meta')
    async meta(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const updater = QuotationsPlugin.getUpdateChecker();
        const licence = QuotationsPlugin.getLicenceStatus();
        const evalState = QuotationsPlugin.getEvalState();
        const summary = describeLicence(licence);
        return res.json({
            name: QuotationsPlugin.getPackageName(),
            version: QuotationsPlugin.getPackageVersion(),
            update: updater ? updater.getStatus() : null,
            selfUpdate: selfUpdateEnv(),
            licensed: !!licence?.valid,
            licence: summary,
            licenceMessage: licence?.valid ? '' : (licence?.message || 'No licence key configured'),
            tier: this.tier(),
            eval: evalState,
            notice: licenceLifecycleNotice(summary, evalState, PLUGIN_ID),
            premiumFeatures: PREMIUM_FEATURES,
            recentStats: await this.service.recentStats(),
            buyUrl: BUY_URL,
        });
    }

    private tier(): 'paid' | 'trial' | 'free' {
        return QuotationsPlugin.isLicensed() ? 'paid' : (QuotationsPlugin.getEvalState()?.active ? 'trial' : 'free');
    }

    // ── Admin: set-up checklist, weekly report, dashboard widget ───────
    @Get('setup')
    async setup(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.setupChecklist());
    }

    /** Dismiss an optional checklist item (only the ones marked dismissible). */
    @Post('setup/dismiss')
    async setupDismiss(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const ok = await this.service.dismissSetupItem(String(body?.key || ''));
        if (!ok) return res.status(400).json({ ok: false, message: 'That item cannot be dismissed' });
        return res.json(await this.service.setupChecklist());
    }

    @Get('digest/settings')
    async digestSettings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const d = this.service.digest();
        if (!d) return res.status(503).json({ message: 'Weekly report not initialised' });
        return res.json(await d.settings());
    }

    @Post('digest/settings')
    async digestUpdate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const d = this.service.digest();
        if (!d) return res.status(503).json({ message: 'Weekly report not initialised' });
        const patch: { enabled?: boolean; recipient?: string | null } = {};
        if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled;
        if (body && 'recipient' in body) patch.recipient = body.recipient === null ? null : String(body.recipient ?? '');
        try { return res.json(await d.updateSettings(patch)); }
        catch (e: any) { return res.status(400).json({ message: e?.message || 'Invalid settings' }); }
    }

    /** Send the week-to-date report now (does not move the weekly clock). */
    @Post('digest/send-test')
    async digestSendTest(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const d = this.service.digest();
        if (!d) return res.status(503).json({ sent: false, to: null, reason: 'Weekly report not initialised' });
        const r = await d.sendNow(String(body?.to || '').trim() || null);
        return res.json({ sent: r.sent, to: r.to, reason: r.reason, subject: r.preview.subject });
    }

    /** This week's report as HTML, for the Preview button. */
    @Get('digest/preview')
    async digestPreview(@Ctx() ctx: RequestContext, @Res() res: Response) {
        noStore(res);
        if (denyUnlessAdmin(ctx, res, false)) return;
        const mail = await this.service.digestPreview();
        return res.type('html').send(mail.html);
    }

    /** Light payload for the Admin dashboard widget (last 7 days). */
    @Get('widget')
    async widget(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const licence = QuotationsPlugin.getLicenceStatus();
        const evalState = QuotationsPlugin.getEvalState();
        const n = licenceLifecycleNotice(describeLicence(licence), evalState, PLUGIN_ID);
        return res.json({
            tier: this.tier(),
            notice: n ? { kind: n.kind, message: n.message, daysLeft: n.daysLeft } : null,
            stats: await this.service.widgetStats(),
            route: '/extensions/quotations',
        });
    }

    @Get('licence/status')
    async licenceStatus(@Ctx() ctx: RequestContext, @Res() res: Response) {
        return this.meta(ctx, res);
    }

    /** Admin-UI licence activation: verify + persist a key at runtime. */
    @Post('licence/activate')
    async licenceActivate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const key = String(body?.key || '').trim();
        if (!key) return res.status(400).json({ ok: false, message: 'Paste a licence key first' });
        const status = QuotationsPlugin.activateRuntimeLicence(key);
        if (!status.valid) return res.status(400).json({ ok: false, message: status.message });
        await this.service.storeLicenceKey(key);
        return res.json({ ok: true, message: status.message });
    }

    @Post('licence/deactivate')
    async licenceDeactivate(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        await this.service.clearStoredLicenceKey();
        QuotationsPlugin.deactivateRuntimeLicence();
        return res.json({ ok: true });
    }

    /** Buy-from-admin: mint a claim token and return the HULO buy-page
     *  URL. Once checkout completes the licence server binds the claim to
     *  the minted key and `licence/claim-status` installs it — no email
     *  round-trip, no .env edit, no restart. */
    @Post('licence/purchase-link')
    async licencePurchaseLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const plan = (['monthly', 'annual', 'lifetime'].includes(String(body?.plan)) ? String(body.plan) : 'annual') as 'monthly' | 'annual' | 'lifetime';
        try {
            const r = await this.purchaseClaimClient().createPurchaseLink(plan, String(body?.email || '').trim() || undefined);
            return res.json({ url: r.url, state: 'pending' });
        } catch (e: any) {
            return res.status(500).json({ message: e?.message || 'Could not start the purchase — try again shortly.' });
        }
    }

    /** Poll target for the admin page while a purchase is pending; with
     *  `?check=1` it asks the licence server right now and installs the
     *  key if it is ready. Installed claims are re-checked daily so a
     *  renewed subscription key lands automatically too. */
    @Get('licence/claim-status')
    async licenceClaimStatus(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('check') check?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const client = this.purchaseClaimClient();
        const st = check ? await client.checkNow() : await client.status();
        return res.json({ ...st, licensed: QuotationsPlugin.isLicensed() });
    }

    /** Stripe billing portal (update card, cancel, switch plan) for the
     *  subscription behind this install's licence. Ownership is proven by
     *  the buy-from-admin claim or by the stored licence key itself. */
    @Post('licence/portal-link')
    async licencePortalLink(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        let storedKey: string | null = null;
        try { storedKey = await this.service.loadStoredLicenceKey(); } catch { storedKey = null; }
        const url = await this.purchaseClaimClient().billingPortalUrl(storedKey);
        if (!url) return res.status(404).json({ message: 'No billing portal is available for this licence (lifetime and master licences have nothing to manage; for a key set via the environment, reply to your receipt email for a portal link).' });
        return res.json({ url });
    }

    /** Buy-from-admin auto-install client (hooks live here so the service
     *  never has to import the plugin class). */
    private purchaseClaimClient() {
        return this.service.initPurchaseClaim({
            packageName: QuotationsPlugin.getPackageName(),
            instanceId: () => evalInstanceId(),
            onLicence: async (key: string) => {
                const status = QuotationsPlugin.activateRuntimeLicence(key);
                if (!status.valid) return false;
                await this.service.storeLicenceKey(key);
                return true;
            },
        });
    }

    async onApplicationBootstrap() {
        await this.purchaseClaimClient().resume().catch(() => undefined);
    }

    /** One-click in-app update (installs a registry-verified version). */
    @Post('update/run')
    async updateRun(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const updater = QuotationsPlugin.getUpdateChecker();
        const target = String(body?.version || updater?.getStatus()?.latest || '').trim();
        if (!target) return res.status(400).json({ ok: false, message: 'No target version known yet — the registry check runs daily; try again shortly.' });
        const result = await performSelfUpdate({ packageName: QuotationsPlugin.getPackageName(), targetVersion: target });
        return res.status(result.ok ? 200 : 400).json(result);
    }

    /** Opt-in evaluation reminder lead — forwarded to the licence server. */
    @Post('eval/remind-me')
    async evalRemindMe(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const email = String(body?.email || '').trim();
        const instanceId = QuotationsPlugin.getEvalInstanceId();
        if (!email || !instanceId) return res.status(400).json({ error: 'bad-request' });
        try {
            const base = (process.env.HULO_LICENCE_EVAL_URL || 'https://elite.charity/licence/eval/register').replace(/\/register$/, '');
            const resp = await fetch(`${base}/lead`, {
                method: 'POST',
                signal: AbortSignal.timeout(8_000),
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ plugin: QuotationsPlugin.getPackageName(), instanceId, email }),
            });
            if (!resp.ok) return res.status(502).json({ error: 'upstream', status: resp.status });
            // Remembered as the weekly report's last-resort recipient.
            await this.service.prefs.set('eval.leadEmail', email.toLowerCase());
            return res.json({ ok: true });
        } catch (e: any) {
            return res.status(502).json({ error: e.message });
        }
    }

    // ── Admin: config ──────────────────────────────────────────────────
    @Get('config')
    async getConfig(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.getAllConfigs());
    }

    @Post('config')
    async saveConfig(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (!body?.channelId) return res.status(400).json({ error: 'channelId required' });
        await this.service.saveConfig(body);
        return res.json({ ok: true });
    }

    // ── Admin: quotes ──────────────────────────────────────────────────
    @Get('quotes')
    async list(@Ctx() ctx: RequestContext, @Res() res: Response, @Query() query: any) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.listQuotes(
            query.channelId ? Number(query.channelId) : null,
            { status: query.status, search: query.q, page: Number(query.page) || 1, perPage: Number(query.perPage) || 25 },
        ));
    }

    @Get('quotes/:id')
    async get(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const q = await this.service.getQuote(Number(id));
        if (!q) return res.status(404).json({ error: 'not-found' });
        return res.json({ ...q, publicUrl: this.service.quoteUrl(q.token) });
    }

    @Post('quotes')
    async create(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            const q = await this.service.createQuote(Number(body?.channelId) || 1, body, this.actor(ctx));
            return res.json(q);
        } catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Put('quotes/:id')
    async update(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try { return res.json(await this.service.updateQuote(Number(id), body, this.actor(ctx))); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Delete('quotes/:id')
    async remove(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try { await this.service.deleteQuote(Number(id)); return res.json({ ok: true }); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Post('quotes/:id/cancel')
    async cancel(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try { return res.json(await this.service.cancelQuote(Number(id), this.actor(ctx))); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Post('quotes/:id/duplicate')
    async duplicate(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try { return res.json(await this.service.duplicateQuote(Number(id), this.actor(ctx), !!body?.asRevision)); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    /** Send (or re-send) the quote email. Premium-gated. */
    @Post('quotes/:id/send')
    async send(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (denyUnlessPremium(res)) return;
        const result = await this.service.sendQuote(Number(id), this.actor(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }

    /** Convert an accepted quote to a draft order. Premium-gated. */
    @Post('quotes/:id/convert')
    async convert(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (denyUnlessPremium(res)) return;
        const result = await this.service.convertToDraftOrder(ctx, Number(id), this.actor(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }

    @Get('stats')
    async stats(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.stats(channelId ? Number(channelId) : null));
    }

    @Get('staff/search')
    async staff(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('q') q?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.searchStaff(String(q || '')));
    }

    /** The signed-in administrator — default identity for "send as". */
    @Get('staff/me')
    async staffMe(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)) : null;
        return res.json(me || {});
    }

    @Get('customers/search')
    async customers(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('q') q?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.searchCustomers(String(q || '')));
    }

    /** Send the quote email to a staff address for checking. Premium-gated
     *  like real sending (it exercises the same SMTP path). */
    @Post('quotes/:id/test-send')
    async testSend(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (denyUnlessPremium(res)) return;
        const to = String(body?.to || '').trim();
        if (!/.+@.+\..+/.test(to)) return res.status(400).json({ ok: false, reason: 'A valid email address is required' });
        const result = await this.service.testSend(Number(id), to);
        return res.status(result.ok ? 200 : 400).json(result);
    }

    /** Rendered customer email for the preview pane. */
    @Get('quotes/:id/preview')
    async preview(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        noStore(res);
        if (denyUnlessAdmin(ctx, res, false)) return;
        const result = await this.service.previewEmail(Number(id));
        if (!result.ok) return res.status(404).json(result);
        return res.type('html').send(result.html);
    }

    @Post('quotes/:id/extend')
    async extend(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try { return res.json(await this.service.extendValidity(Number(id), Number(body?.days) || 30, this.actor(ctx))); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Post('quotes/:id/comment')
    async comment(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try { return res.json(await this.service.addComment(Number(id), String(body?.text || ''), this.actor(ctx))); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Get('variants/search')
    async variants(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string, @Query('q') q?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json(await this.service.searchVariants(Number(channelId) || 1, String(q || '')));
    }

    private actor(ctx: RequestContext): string {
        return String(ctx.activeUserId || 'admin');
    }
}
