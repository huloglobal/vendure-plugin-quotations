import type { Request, Response } from 'express';
import { RequestContext } from '@vendure/core';
import { QuotationService } from './quotation.service';
export declare class QuotationController {
    private service;
    constructor(service: QuotationService);
    publicQuote(token: string, res: Response): Promise<Response<any, Record<string, any>>>;
    publicRespond(token: string, body: any, res: Response): Promise<Response<any, Record<string, any>>>;
    /** Storefronts POST here (JSON). Channel from the `vendure-token` header
     *  or `channelToken` in the body; falls back to the default channel. */
    publicRequest(req: Request, body: any, res: Response): Promise<Response<any, Record<string, any>>>;
    private notFoundHtml;
    meta(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    private tier;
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
    /** Send (or re-send) the quote email. Premium-gated. */
    send(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** Convert an accepted quote to a draft order. Premium-gated. */
    convert(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    stats(ctx: RequestContext, res: Response, channelId?: string): Promise<Response<any, Record<string, any>> | undefined>;
    staff(ctx: RequestContext, res: Response, q?: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** The signed-in administrator — default identity for "send as". */
    staffMe(ctx: RequestContext, res: Response): Promise<Response<any, Record<string, any>> | undefined>;
    customers(ctx: RequestContext, res: Response, q?: string): Promise<Response<any, Record<string, any>> | undefined>;
    /** Send the quote email to a staff address for checking. Premium-gated
     *  like real sending (it exercises the same SMTP path). */
    testSend(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    /** Rendered customer email for the preview pane. */
    preview(ctx: RequestContext, res: Response, id: string): Promise<Response<any, Record<string, any>> | undefined>;
    extend(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    comment(ctx: RequestContext, res: Response, id: string, body: any): Promise<Response<any, Record<string, any>> | undefined>;
    variants(ctx: RequestContext, res: Response, channelId?: string, q?: string): Promise<Response<any, Record<string, any>> | undefined>;
    private actor;
}
//# sourceMappingURL=quotation.controller.d.ts.map