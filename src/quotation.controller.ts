// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Ctx, Permission, RequestContext } from '@vendure/core';
import { performSelfUpdate, selfUpdateEnv, evalInstanceId, describeLicence, licenceLifecycleNotice, isAdminApiSession } from '@huloglobal/vendure-licence-sdk';

import { noStore } from './no-store';
import { HitLimiter } from './rate-limit';
import { QuotationService, PREMIUM_FEATURES } from './quotation.service';
import { PremiumRequired, QuotationProService } from './pro.service';
import { QuotationPaymentService } from './payment.service';
import { WEBHOOK_EVENTS } from './pro-settings';
import { canDecide } from './approvals';
import { QuotationsPlugin } from './plugin';
import { renderQuotePage } from './templates';
import { requestClientIp } from './client-ip';

const PLUGIN_ID = 'vendure-plugin-quotations';
const BUY_URL = `https://elite.charity/licence/buy/${PLUGIN_ID}`;

function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean | 'superadmin'): boolean {
    const needed = write === 'superadmin' ? [Permission.SuperAdmin] : write ? [Permission.UpdateSettings] : [Permission.ReadSettings];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) { res.status(403).json({ error: 'forbidden' }); return true; }
    return false;
}

const DEFAULT_CHANNEL_CODE = '__default_channel__';
/** null = every channel; otherwise the channel ids the caller may see or change. */
export type ChannelScope = number[] | null;

/**
 * The channels an admin request may see or change. `userHasPermissions` only proves the
 * permission on the ACTIVE channel (the `vendure-token` header), so an administrator whose
 * role covers one channel could read and change every channel's quotes, customers and
 * settings. Holding the permission on the default channel means every channel; otherwise
 * only the active channel.
 */
export function channelScope(ctx: RequestContext, write = false): ChannelScope {
    const needed = write ? Permission.UpdateSettings : Permission.ReadSettings;
    const def = (ctx.session?.user?.channelPermissions || []).find((c: any) => c.code === DEFAULT_CHANNEL_CODE);
    if (def && (def.permissions.includes(needed) || def.permissions.includes(Permission.SuperAdmin))) return null;
    return [Number(ctx.channelId)];
}

/** Install-wide settings (licence, weekly report, webhooks, sales reports, Pro settings): default-channel admins only. */
function denyUnlessInstallAdmin(ctx: RequestContext, res: Response, write: boolean | 'superadmin'): boolean {
    if (denyUnlessAdmin(ctx, res, write)) return true;
    if (channelScope(ctx, write !== false) !== null) { res.status(403).json({ error: 'forbidden', message: 'Install-wide settings need a role on the default channel.' }); return true; }
    return false;
}

/**
 * The channel filter for a request that names one (or none = "all"): `undefined` when the
 * named channel is outside the caller's scope; a scoped caller asking for "all" gets their own.
 */
function scopedChannelFilter(ctx: RequestContext, raw: any, write = false): number | null | undefined {
    const scope = channelScope(ctx, write);
    const id = raw === undefined || raw === null || raw === '' ? null : Number(raw);
    if (id !== null && (!Number.isInteger(id) || id <= 0)) return undefined;
    if (!scope) return id;
    if (id === null) return scope[0];
    return scope.includes(id) ? id : undefined;
}

/** Premium = licensed OR inside the 14-day evaluation. */
function denyUnlessPremium(res: Response, feature = 'This feature'): boolean {
    if (QuotationsPlugin.hasPremiumAccess()) return false;
    res.status(402).json({
        error: 'licence-required',
        message: `${feature} needs a licence (or the 14-day evaluation). Quoting, sending, reminders and pay links stay free.`,
        buyUrl: BUY_URL,
    });
    return true;
}

/** Map a thrown error to a response: a premium refusal is a 402, everything else a 400. */
function fail(res: Response, e: any) {
    if (e instanceof PremiumRequired) {
        return res.status(402).json({ error: 'licence-required', message: e.message, buyUrl: BUY_URL });
    }
    return res.status(400).json({ error: e?.message || 'failed', message: e?.message || 'failed' });
}

/** Public routes, per client address and sliding minute. */
const PDF_PER_MINUTE = 20;
/** Quote page views (a customer re-opening their quote, a printer, a link preview). */
const PAGE_PER_MINUTE = 120;
/** Accept / decline posts: a person needs a handful; more is guessing tokens or a loop. */
const RESPOND_PER_MINUTE = 20;

@Controller('quotations')
export class QuotationController {
    constructor(private service: QuotationService, private pro: QuotationProService, private payments: QuotationPaymentService) {}

    /** Exposed for tests. */
    readonly limiter = new HitLimiter();
    private pdfAllowed(key: string): boolean {
        return this.limiter.allow('pdf', key, PDF_PER_MINUTE);
    }

    // ── Public: the customer quote page ────────────────────────────────
    @Get('quote/:token')
    async publicQuote(@Req() req: Request, @Param('token') token: string, @Res() res: Response) {
        noStore(res);
        if (!this.limiter.allow('page', req.ip || 'unknown', PAGE_PER_MINUTE)) return res.status(429).type('text').send('Too many requests — try again in a minute.');
        const q = await this.service.markViewed(String(token || ''));
        if (!q || q.status === 'draft' || q.status === 'requested') return res.status(404).type('html').send(this.notFoundHtml());
        const cfg = await this.service.getConfig(q.channelId);
        return res.type('html').send(renderQuotePage(q, cfg, { extra: await this.service.pageExtras(q), codes: this.service.partNumberDisplay() }));
    }

    /** The quote as a PDF, from the customer link. Does not count as opening the quote. */
    @Get('quote/:token/pdf')
    async publicPdf(@Req() req: Request, @Param('token') token: string, @Res() res: Response) {
        noStore(res);
        if (!this.pdfAllowed(req.ip || 'unknown')) return res.status(429).type('text').send('Too many downloads — try again in a minute.');
        const q = await this.service.getQuoteByToken(String(token || ''));
        if (!q || q.status === 'draft' || q.status === 'requested') return res.status(404).type('html').send(this.notFoundHtml());
        const out = await this.service.quotePdf(Number(q.id));
        if (!out) return res.status(404).type('html').send(this.notFoundHtml());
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
    @Get('my')
    async myQuotes(@Ctx() ctx: RequestContext, @Res() res: Response) {
        noStore(res);
        const customerId = await this.service.customerIdForUser(ctx.activeUserId as any);
        if (!customerId) return res.status(401).json({ error: 'not-signed-in', message: 'Sign in to see your quotes.' });
        return res.json({ items: await this.service.quotesForCustomer(customerId, Number(ctx.channelId) || null) });
    }

    @Post('quote/:token')
    async publicRespond(@Req() req: Request, @Param('token') token: string, @Body() body: any, @Res() res: Response) {
        noStore(res);
        if (!this.limiter.allow('respond', req.ip || 'unknown', RESPOND_PER_MINUTE)) return res.status(429).type('text').send('Too many attempts — try again in a minute.');
        const action = body?.action === 'decline' ? 'decline' : 'accept';
        const result = await this.service.respond(String(token || ''), action, String(body?.name || ''), String(body?.comment || ''), String(body?.v || ''),
            { poNumber: body?.poNumber, vatNumber: body?.vatNumber });
        const q = result.quote || (await this.service.getQuoteByToken(String(token || '')));
        if (!q) return res.status(404).type('html').send(this.notFoundHtml());
        const cfg = await this.service.getConfig(q.channelId);
        return res.type('html').send(renderQuotePage(q, cfg, {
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
    @Post('request')
    async publicRequest(@Ctx() ctx: RequestContext, @Req() req: Request, @Body() body: any, @Res() res: Response) {
        const token = String(req.headers['vendure-token'] || body?.channelToken || '');
        const channelId = await this.service.channelIdForToken(token);
        // req.ip (the host's own trust-proxy setting), or the shopper's address relayed by a storefront
        // server that proved itself with the shared secret (trustedClientIp option); never a bare header.
        const clientIp = requestClientIp(req as any, this.service.getOptions().trustedClientIp);
        const clientKey = clientIp || String(body?.email || '');
        try {
            // A signed-in storefront customer's request is linked to their account ("My quotes").
            const customerId = await this.service.customerIdForUser(ctx?.activeUserId as any).catch(() => null);
            const result = await this.service.createRequest(channelId, body || {}, clientKey, customerId, clientIp);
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
            // 0.13.0: manufacturer part numbers on quote lines (the editor's "Part no." column).
            partNumbers: this.service.partNumberSettings(),
        });
    }

    private tier(): 'paid' | 'trial' | 'free' {
        return QuotationsPlugin.isLicensed() ? 'paid' : (QuotationsPlugin.getEvalState()?.active ? 'trial' : 'free');
    }

    // ── Admin: set-up checklist, weekly report, dashboard widget ───────
    /** The set-up checklist is premium: without premium it reports nothing to do (and the card stays hidden). */
    @Get('setup')
    async setup(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (!QuotationsPlugin.hasPremiumAccess()) return res.json({ items: [], complete: true, locked: true });
        return res.json(await this.service.setupChecklist());
    }

    /** Dismiss an optional checklist item (only the ones marked dismissible). */
    @Post('setup/dismiss')
    async setupDismiss(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (denyUnlessPremium(res, 'The set-up checklist')) return;
        const ok = await this.service.dismissSetupItem(String(body?.key || ''));
        if (!ok) return res.status(400).json({ ok: false, message: 'That item cannot be dismissed' });
        return res.json(await this.service.setupChecklist());
    }

    @Get('digest/settings')
    async digestSettings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const d = this.service.digest();
        if (!d) return res.status(503).json({ message: 'Weekly report not initialised' });
        return res.json({ ...(await d.settings()), premium: QuotationsPlugin.hasPremiumAccess() });
    }

    @Post('digest/settings')
    async digestUpdate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        const d = this.service.digest();
        if (!d) return res.status(503).json({ message: 'Weekly report not initialised' });
        const patch: { enabled?: boolean; recipient?: string | null } = {};
        if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled;
        if (body && 'recipient' in body) patch.recipient = body.recipient === null ? null : String(body.recipient ?? '');
        try { return res.json({ ...(await d.updateSettings(patch)), premium: QuotationsPlugin.hasPremiumAccess() }); }
        catch (e: any) { return res.status(400).json({ message: e?.message || 'Invalid settings' }); }
    }

    /** Send the week-to-date report now (does not move the weekly clock). */
    @Post('digest/send-test')
    async digestSendTest(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        if (denyUnlessPremium(res, 'The weekly report')) return;
        const d = this.service.digest();
        if (!d) return res.status(503).json({ sent: false, to: null, reason: 'Weekly report not initialised' });
        const r = await d.sendNow(String(body?.to || '').trim() || null);
        return res.json({ sent: r.sent, to: r.to, reason: r.reason, subject: r.preview.subject });
    }

    /** This week's report as HTML, for the Preview button. */
    @Get('digest/preview')
    async digestPreview(@Ctx() ctx: RequestContext, @Res() res: Response) {
        noStore(res);
        if (denyUnlessInstallAdmin(ctx, res, false)) return;
        if (denyUnlessPremium(res, 'The weekly report')) return;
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
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        const key = String(body?.key || '').trim();
        if (!key) return res.status(400).json({ ok: false, message: 'Paste a licence key first' });
        const status = QuotationsPlugin.activateRuntimeLicence(key);
        if (!status.valid) return res.status(400).json({ ok: false, message: status.message });
        await this.service.storeLicenceKey(key);
        return res.json({ ok: true, message: status.message });
    }

    @Post('licence/deactivate')
    async licenceDeactivate(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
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
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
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
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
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
        if (denyUnlessInstallAdmin(ctx, res, 'superadmin')) return;
        const updater = QuotationsPlugin.getUpdateChecker();
        const target = String(body?.version || updater?.getStatus()?.latest || '').trim();
        if (!target) return res.status(400).json({ ok: false, message: 'No target version known yet — the registry check runs daily; try again shortly.' });
        const result = await performSelfUpdate({ packageName: QuotationsPlugin.getPackageName(), targetVersion: target });
        return res.status(result.ok ? 200 : 400).json(result);
    }

    /** Opt-in evaluation reminder lead — forwarded to the licence server. */
    @Post('eval/remind-me')
    async evalRemindMe(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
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
        const scope = channelScope(ctx);
        const all = await this.service.getAllConfigs();
        return res.json(scope ? all.filter(c => scope.includes(Number(c.channelId))) : all);
    }

    @Post('config')
    async saveConfig(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (!body?.channelId) return res.status(400).json({ error: 'channelId required' });
        if (!scopedChannelFilter(ctx, body.channelId, true)) return res.status(403).json({ error: 'forbidden' });
        await this.service.saveConfig(body);
        return res.json({ ok: true });
    }

    // ── Admin: quotes ──────────────────────────────────────────────────
    @Get('quotes')
    async list(@Ctx() ctx: RequestContext, @Res() res: Response, @Query() query: any) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const channelId = scopedChannelFilter(ctx, query.channelId || null);
        if (channelId === undefined) return res.status(403).json({ error: 'forbidden' });
        return res.json(await this.service.listQuotes(
            channelId,
            { status: query.status, search: query.q, page: Number(query.page) || 1, perPage: Number(query.perPage) || 25 },
        ));
    }

    @Get('quotes/:id')
    async get(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (await this.denyQuote(ctx, res, id, false)) return;
        const q = await this.service.getQuote(Number(id));
        if (!q) return res.status(404).json({ error: 'not-found' });
        return res.json({ ...q, publicUrl: this.service.quoteUrl(q.token) });
    }

    @Post('quotes')
    async create(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const channelId = scopedChannelFilter(ctx, Number(body?.channelId) || (channelScope(ctx, true) ? null : 1), true);
        if (!channelId) return res.status(403).json({ error: 'forbidden' });
        try {
            const q = await this.service.createQuote(channelId, body, this.actor(ctx));
            return res.json(q);
        } catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Put('quotes/:id')
    async update(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { return res.json(await this.service.updateQuote(Number(id), body, this.actor(ctx))); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Delete('quotes/:id')
    async remove(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { await this.service.deleteQuote(Number(id)); return res.json({ ok: true }); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Post('quotes/:id/cancel')
    async cancel(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { return res.json(await this.service.cancelQuote(Number(id), this.actor(ctx))); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Post('quotes/:id/duplicate')
    async duplicate(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { return res.json(await this.service.duplicateQuote(Number(id), this.actor(ctx), !!body?.asRevision)); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    /** Send (or re-send) the quote email. Free. */
    @Post('quotes/:id/send')
    async send(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        const result = await this.service.sendQuote(Number(id), await this.actorLabel(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }

    /** The store shared the quote itself: open it for the customer without e-mailing. Free. */
    @Post('quotes/:id/mark-sent')
    async markSent(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        const result = await this.service.markSent(Number(id), await this.actorLabel(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }

    /** Convert an accepted quote to a draft order from the admin. Premium-gated (the pay link converts on its own, free). */
    @Post('quotes/:id/convert')
    async convert(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        if (denyUnlessPremium(res, 'Converting quotes to draft orders from the admin')) return;
        const result = await this.service.convertToDraftOrder(ctx, Number(id), this.actor(ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }

    @Get('stats')
    async stats(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const ch = scopedChannelFilter(ctx, channelId || null);
        if (ch === undefined) return res.status(403).json({ error: 'forbidden' });
        return res.json(await this.service.stats(ch));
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
        // A channel-scoped administrator only finds the customers of their own channel.
        const scope = channelScope(ctx);
        return res.json(await this.service.searchCustomers(String(q || ''), scope ? scope[0] : null));
    }

    /** Send the quote email to a staff address for checking. Free. */
    @Post('quotes/:id/test-send')
    async testSend(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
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
        if (await this.denyQuote(ctx, res, id, false)) return;
        const result = await this.service.previewEmail(Number(id));
        if (!result.ok) return res.status(404).json(result);
        return res.type('html').send(result.html);
    }

    @Post('quotes/:id/extend')
    async extend(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { return res.json(await this.service.extendValidity(Number(id), Number(body?.days) || 30, this.actor(ctx))); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    /** The customer's PO and VAT numbers, in any state (they are not part of what the customer accepts). Free. */
    @Post('quotes/:id/references')
    async references(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try {
            return res.json(await this.service.setReferences(Number(id), { poNumber: body?.poNumber, customerVatNumber: body?.customerVatNumber }, this.actor(ctx)));
        } catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Post('quotes/:id/comment')
    async comment(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { return res.json(await this.service.addComment(Number(id), String(body?.text || ''), this.actor(ctx))); }
        catch (e: any) { return res.status(400).json({ error: e.message }); }
    }

    @Get('variants/search')
    async variants(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string, @Query('q') q?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const ch = scopedChannelFilter(ctx, Number(channelId) || (channelScope(ctx) ? null : 1));
        if (!ch) return res.status(403).json({ error: 'forbidden' });
        return res.json(await this.service.searchVariants(ch, String(q || '')));
    }

    // ── Admin: staff preview, PDF, 12-month report (free) ───────────────
    /** The customer page as the customer sees it; not an opening, the accept form switched off. */
    @Get('quotes/:id/page')
    async staffPreview(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        noStore(res);
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (await this.denyQuote(ctx, res, id, false)) return;
        const html = await this.service.staffPreviewHtml(Number(id));
        if (!html) return res.status(404).json({ error: 'not-found' });
        return res.type('html').send(html);
    }

    @Get('quotes/:id/pdf')
    async adminPdf(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        noStore(res);
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (await this.denyQuote(ctx, res, id, false)) return;
        const out = await this.service.quotePdf(Number(id));
        if (!out) return res.status(404).json({ error: 'not-found' });
        res.setHeader('Content-Disposition', `inline; filename="${out.filename}"`);
        return res.type('application/pdf').send(out.pdf);
    }

    @Get('reports/monthly')
    async monthly(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const ch = scopedChannelFilter(ctx, channelId || null);
        if (ch === undefined) return res.status(403).json({ error: 'forbidden' });
        return res.json(await this.service.monthlyReport(ch));
    }

    // ── Admin: sales reports (premium) ──────────────────────────────────
    @Get('reports/sales')
    async sales(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('from') from?: string, @Query('to') to?: string) {
        if (denyUnlessInstallAdmin(ctx, res, false)) return;
        try {
            const r = QuotationProService.range(from, to);
            return res.json({
                from: r.fromDay, to: r.toDay,
                byStaff: await this.pro.reportByStaff(r.from, r.to),
                bySource: await this.pro.reportBySource(r.from, r.to),
            });
        } catch (e: any) { return fail(res, e); }
    }

    @Get('reports/sales-csv')
    async salesCsv(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('from') from?: string, @Query('to') to?: string) {
        noStore(res);
        if (denyUnlessInstallAdmin(ctx, res, false)) return;
        try {
            const r = QuotationProService.range(from, to);
            const csv = await this.pro.reportCsv(r.from, r.to);
            res.setHeader('Content-Disposition', `attachment; filename="quotes-${r.fromDay}-to-${r.toDay}.csv"`);
            return res.type('text/csv; charset=utf-8').send(csv);
        } catch (e: any) { return fail(res, e); }
    }

    // ── Admin: premium settings (approvals, deposits, follow-ups, webhooks) ──
    @Get('pro/settings')
    async proSettings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const settings = await this.pro.settings();
        // The webhook signing secret is install-wide: only for default-channel administrators who can change settings.
        const canWrite = ctx.userHasPermissions([Permission.UpdateSettings]) && channelScope(ctx, true) === null;
        return res.json({
            settings, premium: QuotationsPlugin.hasPremiumAccess(), webhookEvents: WEBHOOK_EVENTS,
            // The signing secret is shown to administrators who can change settings only.
            webhookSecret: canWrite && settings.webhooks.length ? await this.pro.webhookSecret() : null,
            payLinks: { available: this.payments.available(), source: this.payments.payLinkProvider()?.source || null },
        });
    }

    @Post('pro/settings')
    async saveProSettings(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        try {
            const r = await this.pro.saveSettings(body || {});
            return res.json({ ok: r.errors.length === 0, settings: r.settings, errors: r.errors });
        } catch (e: any) { return fail(res, e); }
    }

    // ── Admin: templates (premium) ──────────────────────────────────────
    @Get('templates')
    async templates(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.json({ items: await this.pro.listTemplates(), premium: QuotationsPlugin.hasPremiumAccess() });
    }

    @Post('quotes/:id/save-template')
    async saveTemplate(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { return res.json(await this.pro.saveTemplateFromQuote(Number(id), String(body?.name || ''), await this.actorLabel(ctx))); }
        catch (e: any) { return fail(res, e); }
    }

    @Post('templates/:id/new-quote')
    async quoteFromTemplate(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)) : null;
            const channelId = scopedChannelFilter(ctx, Number(body?.channelId) || (channelScope(ctx, true) ? null : 1), true);
            if (!channelId) return res.status(403).json({ error: 'forbidden' });
            return res.json(await this.pro.quoteFromTemplate(Number(id), channelId, await this.actorLabel(ctx), me || {}));
        } catch (e: any) { return fail(res, e); }
    }

    @Put('templates/:id')
    async renameTemplate(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        try { await this.pro.renameTemplate(Number(id), String(body?.name || '')); return res.json({ ok: true }); }
        catch (e: any) { return fail(res, e); }
    }

    @Delete('templates/:id')
    async deleteTemplate(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        try { await this.pro.deleteTemplate(Number(id)); return res.json({ ok: true }); }
        catch (e: any) { return fail(res, e); }
    }

    // ── Admin: discount approval (premium) ──────────────────────────────
    @Get('quotes/:id/approval')
    async approval(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (await this.denyQuote(ctx, res, id, false)) return;
        try {
            const info = await this.pro.approvalInfo(Number(id));
            const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)) : null;
            const q = await this.service.getQuote(Number(id));
            const decide = canDecide({
                approverEmail: me?.email || '', isSuperAdmin: ctx.userHasPermissions([Permission.SuperAdmin]),
                settings: await this.pro.settings(), preparerEmail: q?.preparedByEmail || info.row?.requestedBy || '',
            });
            return res.json({ ...info, canDecide: decide.ok, cannotDecideReason: decide.ok ? null : decide.reason });
        } catch (e: any) { return fail(res, e); }
    }

    @Post('quotes/:id/approval/request')
    async requestApproval(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { await this.pro.requestApproval(Number(id), await this.actorLabel(ctx)); return res.json({ ok: true }); }
        catch (e: any) { return fail(res, e); }
    }

    @Post('quotes/:id/approval/decide')
    async decideApproval(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try {
            const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)) : null;
            if (!me?.email) return res.status(403).json({ error: 'You are not an approver for discount approval.' });
            await this.pro.decideApproval(Number(id), body?.decision === 'approve', String(body?.comment || ''),
                { email: me.email, name: me.name, isSuperAdmin: ctx.userHasPermissions([Permission.SuperAdmin]) });
            return res.json({ ok: true });
        } catch (e: any) { return fail(res, e); }
    }

    @Get('approvals/pending')
    async pendingApprovals(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const scope = channelScope(ctx);
        const items = await this.pro.pendingApprovals();
        return res.json({ items: scope ? items.filter((i: any) => scope.includes(Number(i.channelId))) : items });
    }

    // ── Admin: webhooks (premium) ───────────────────────────────────────
    @Get('webhooks/log')
    async webhookLog(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessInstallAdmin(ctx, res, false)) return;
        return res.json({ items: await this.pro.webhookLog(100) });
    }

    @Post('webhooks/:hookId/test')
    async webhookTest(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('hookId') hookId: string) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        try {
            const row = await this.pro.testWebhook(String(hookId));
            if (!row) return res.status(404).json({ error: 'Webhook not found' });
            return res.json(row);
        } catch (e: any) { return fail(res, e); }
    }

    @Post('webhooks/log/:id/retry')
    async webhookRetry(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        try { return res.json({ ok: await this.pro.retryWebhook(Number(id)) }); }
        catch (e: any) { return fail(res, e); }
    }

    @Post('webhooks/secret/regenerate')
    async webhookSecret(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessInstallAdmin(ctx, res, true)) return;
        try { return res.json({ secret: await this.pro.regenerateWebhookSecret() }); }
        catch (e: any) { return fail(res, e); }
    }

    // ── Admin: pay links (free) and deposits (premium) ──────────────────
    @Get('quotes/:id/payment')
    async payment(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (await this.denyQuote(ctx, res, id, false)) return;
        try { return res.json(await this.payments.adminInfo(Number(id))); }
        catch (e: any) { return fail(res, e); }
    }

    @Post('quotes/:id/pay-link')
    async payLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        const r = await this.payments.createPayLink(Number(id), await this.actorLabel(ctx), { email: !!body?.email });
        return res.status(r.ok ? 200 : 400).json(r);
    }

    @Post('quotes/:id/pay-link/email')
    async payLinkEmail(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        const r = await this.payments.emailPayLink(Number(id), await this.actorLabel(ctx));
        return res.status(r.ok ? 200 : 400).json(r);
    }

    @Post('quotes/:id/deposit')
    async deposit(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        try { await this.payments.setDepositOverride(Number(id), String(body?.mode || ''), body?.pct); return res.json(await this.payments.adminInfo(Number(id))); }
        catch (e: any) { return fail(res, e); }
    }

    @Post('quotes/:id/balance')
    async balance(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        if (await this.denyQuote(ctx, res, id, true)) return;
        const r = await this.payments.createBalance(Number(id), await this.actorLabel(ctx), { email: !!body?.email });
        return res.status(r.ok ? 200 : 400).json(r);
    }

    /** True (and a 404 sent) when quote `id` is outside the caller's channels. */
    private async denyQuote(ctx: RequestContext, res: Response, id: string, write: boolean): Promise<boolean> {
        const scope = channelScope(ctx, write);
        if (!scope) return false;
        const q = await this.service.getQuote(Number(id)).catch(() => null);
        if (q && scope.includes(Number(q.channelId))) return false;
        res.status(404).json({ error: 'not-found' });
        return true;
    }

    private actor(ctx: RequestContext): string {
        return String(ctx.activeUserId || 'admin');
    }

    /** The administrator's e-mail address for the trail (falls back to the user id). */
    private async actorLabel(ctx: RequestContext): Promise<string> {
        const me = ctx.activeUserId ? await this.service.staffForUser(Number(ctx.activeUserId)).catch(() => null) : null;
        return me?.email || this.actor(ctx);
    }
}
