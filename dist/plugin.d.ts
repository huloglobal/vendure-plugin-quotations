import { ProcessContext, Type } from '@vendure/core';
import { LicenceStatus, UpdateChecker, EvaluationState } from '@huloglobal/vendure-licence-sdk';
import { QuotationService } from './quotation.service';
import { QuotationsPluginOptions } from './types';
export interface QuotationsInitOptions extends QuotationsPluginOptions {
    /** JWT licence from huloglobal.com. Without it the plugin runs in the
     *  FREE tier: build, send, chase and remind, the customer page, PDF,
     *  storefront requests, "My quotes" and pay links on acceptance. Admin
     *  conversion to draft orders, templates, follow-up sequences, discount
     *  approval, webhooks, sales reports, deposits, the weekly report and the
     *  set-up checklist need a licence (or the 14-day evaluation). */
    licenceKey?: string;
}
export declare function getOptions(): QuotationsInitOptions;
/**
 * `@huloglobal/vendure-plugin-quotations`
 *
 * End-to-end quotation engine for Vendure: build quotes from the
 * catalogue (or free-text lines) with per-line and quote-level
 * discounts, VAT and validity; email the customer a branded, signed
 * quote link; track viewed/accepted/declined with a typed-name
 * signature; auto-expire, chase unopened quotes, remind before expiry;
 * convert accepted quotes to draft orders at the exact quoted total.
 */
export declare class QuotationsPlugin {
    private service;
    private processContext;
    private static revocation;
    private static updateChecker;
    private static heartbeat;
    private static licenceStatus;
    private static evalClient;
    static getUpdateChecker(): UpdateChecker | null;
    static getPackageVersion(): string;
    static getPackageName(): string;
    static getLicenceStatus(): LicenceStatus | null;
    static isLicensed(): boolean;
    static getEvalState(): EvaluationState | null;
    static getEvalInstanceId(): string | null;
    /** Licensed installs AND installs inside the 14-day server-anchored
     *  evaluation window get the full feature set. */
    static hasPremiumAccess(): boolean;
    private static licenceHost;
    /** The key currently in force (env/init, admin-activated or claim-installed) — what the heartbeat reports. */
    private static activeLicenceKey;
    /** Verify + apply a licence key at runtime (admin-UI activation).
     *  Identical checks to boot-time verification: signature, pluginId,
     *  domain binding, expiry, revocation list. Only applied when valid. */
    static activateRuntimeLicence(key: string): LicenceStatus;
    /** Drop an admin-activated key at runtime: back to unlicensed state
     *  (an env/init key, if any, is re-verified by the caller flow) and
     *  the evaluation clock resumes from wherever the server says it is. */
    static deactivateRuntimeLicence(): void;
    constructor(service: QuotationService, processContext: ProcessContext);
    /** Apply an admin-activated licence key persisted in the DB. Runs
     *  after DI is up; an explicitly configured env/init key wins. Then
     *  starts the weekly report scheduler on the worker. */
    onApplicationBootstrap(): Promise<void>;
    static init(options?: QuotationsInitOptions): Type<QuotationsPlugin>;
    static uiExtensions: {
        extensionPath: string;
        ngModules: ({
            type: "lazy";
            route: string;
            ngModuleFileName: string;
            ngModuleName: string;
        } | {
            type: "shared";
            ngModuleFileName: string;
            ngModuleName: string;
            route?: undefined;
        })[];
    };
}
//# sourceMappingURL=plugin.d.ts.map