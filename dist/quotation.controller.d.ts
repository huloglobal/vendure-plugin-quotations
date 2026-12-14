import type { Request, Response } from 'express';
import { RequestContext } from '@vendure/core';
import { HitLimiter } from './rate-limit';
import { QuotationService } from './quotation.service';
import { QuotationProService } from './pro.service';
import { QuotationPaymentService } from './payment.service';
/** null = every channel; otherwise the channel ids the caller may see or change. */
export type ChannelScope = number[] | null;
/**
 * The channels an admin request may see or change. `userHasPermissions` only proves the
 * permission on the ACTIVE channel (the `vendure-token` header), so an administrator whose
 * role covers one channel could read and change every channel's quotes, customers and
 * settings. Holding the permission on the default channel means every channel; otherwise
 * only the active channel.
 */
export declare function channelScope(ctx: RequestContext, write?: boolean): ChannelScope;
export declare class QuotationController {
    private service;
    private pro;
    private payments;
    constructor(service: QuotationService, pro: QuotationProService, payments: QuotationPaymentService);
    /** Exposed for tests. */
    readonly limiter: HitLimiter;
    private pdfAllowed;
    publicQuote(req: Request, token: string, res: Response): Promise<Response<any, Record<string, any>>>;
    /** The quote as a PDF, from the customer link. Does not count as opening the quote. */
    publicPdf(req: Request, token: string, res: Response): Promise<Response<any, Record<string, any>>>;
    /**
     * The signed-in customer's quotes on this channel (shop session cookie or
     * bearer token, channel from the `vendure-token` header). Each row has the
     * quote link, the PDF link and, when one is due, the pay link.
     */
    myQuotes(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>>>;
    publicRespond(req: Request, token: string, body: any, res: Response): Promise<Response<any, Record<string, any>>>;
    /** Storefronts POST here (JSON). Channel from the `vendure-token` header
     *  or `channelToken` in the body; falls back to the default channel. */
    publicRequest(ctx: RequestContext, req: Request, body: any, res: Response): Promise<Response<any, Record<string, any>>>;
    private notFoundHtml;
    meta(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    private tier;
    /** The set-up checklist is premium: without premium it reports nothing to do (and the card stays hidden). */
    setup(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    /** Dismiss an optional checklist item (only the ones marked dismissible). */
    setupDismiss(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    digestSettings(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    digestUpdate(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** Send the week-to-date report now (does not move the weekly clock). */
    digestSendTest(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** This week's report as HTML, for the Preview button. */
    digestPreview(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    /** Light payload for the Admin dashboard widget (last 7 days). */
    widget(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    licenceStatus(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    /** Admin-UI licence activation: verify + persist a key at runtime. */
    licenceActivate(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    licenceDeactivate(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    /** Buy-from-admin: mint a claim token and return the HULO buy-page
     *  URL. Once checkout completes the licence server binds the claim to
     *  the minted key and `licence/claim-status` installs it — no email
     *  round-trip, no .env edit, no restart. */
    licencePurchaseLink(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** Poll target for the admin page while a purchase is pending; with
     *  `?check=1` it asks the licence server right now and installs the
     *  key if it is ready. Installed claims are re-checked daily so a
     *  renewed subscription key lands automatically too. */
    licenceClaimStatus(ctx: RequestContext, res: Response, check?: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** Stripe billing portal (update card, cancel, switch plan) for the
     *  subscription behind this install's licence. Ownership is proven by
     *  the buy-from-admin claim or by the stored licence key itself. */
    licencePortalLink(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    /** Buy-from-admin auto-install client (hooks live here so the service
     *  never has to import the plugin class). */
    private purchaseClaimClient;
    onApplicationBootstrap(): Promise<void>;
    /** One-click in-app update (installs a registry-verified version). */
    updateRun(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** Opt-in evaluation reminder lead — forwarded to the licence server. */
    evalRemindMe(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    getConfig(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    saveConfig(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    list(ctx: RequestContext, res: Response, query: any): Promise<Response<any, Record<string, any>> | undefined>;
    get(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    create(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    update(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    remove(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    cancel(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    duplicate(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** Send (or re-send) the quote email. Free. */
    send(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** The store shared the quote itself: open it for the customer without e-mailing. Free. */
    markSent(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** Convert an accepted quote to a draft order from the admin. Premium-gated (the pay link converts on its own, free). */
    convert(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    stats(ctx: RequestContext, res: Response, channelId?: string): Promise<Response<any, Record<string, any>> | undefined>;
    staff(ctx: RequestContext, res: Response, q?: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** The signed-in administrator — default identity for "send as". */
    staffMe(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    customers(ctx: RequestContext, res: Response, q?: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** Send the quote email to a staff address for checking. Free. */
    testSend(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** Rendered customer email for the preview pane. */
    preview(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    extend(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** The customer's PO and VAT numbers, in any state (they are not part of what the customer accepts). Free. */
    references(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    comment(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    variants(ctx: RequestContext, res: Response, channelId?: string, q?: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** The customer page as the customer sees it; not an opening, the accept form switched off. */
    staffPreview(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    adminPdf(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    monthly(ctx: RequestContext, res: Response, channelId?: string): Promise<Response<any, Record<string, any>> | undefined>;
    sales(ctx: RequestContext, res: Response, from?: string, to?: string): Promise<Response<any, Record<string, any>> | undefined>;
    salesCsv(ctx: RequestContext, res: Response, from?: string, to?: string): Promise<Response<any, Record<string, any>> | undefined>;
    proSettings(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    saveProSettings(ctx: RequestContext, res: Response, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    templates(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    saveTemplate(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    quoteFromTemplate(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    renameTemplate(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    deleteTemplate(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    approval(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    requestApproval(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    decideApproval(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    pendingApprovals(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    webhookLog(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    webhookTest(ctx: RequestContext, res: Response, hookId: string): Promise<Response<any, Record<string, any>> | undefined>;
    webhookRetry(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    webhookSecret(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    payment(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    payLink(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    payLinkEmail(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    deposit(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    balance(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** True (and a 404 sent) when quote `id` is outside the caller's channels. */
    private denyQuote;
    private actor;
    /** The administrator's e-mail address for the trail (falls back to the user id). */
    private actorLabel;
}
//# sourceMappingURL=quotation.controller.d.ts.map