import { PluginCommonModule, Type, VendurePlugin } from '@vendure/core';
import {
    fingerprintPublicKey, Heartbeat, LicenceStatus, RevocationChecker, UpdateChecker,
    verifyLicence, warnIfIncompatibleVendure, EvaluationClient, EvaluationState,
} from '@huloglobal/vendure-licence-sdk';

import { QuotationService } from './quotation.service';
import { QuotationController } from './quotation.controller';
import { QuotationCrons } from './crons';
import { QuotationsPluginOptions } from './types';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PKG_VERSION: string = require('../package.json').version;
const PKG_NAME = '@huloglobal/vendure-plugin-quotations';
const PLUGIN_ID = 'vendure-plugin-quotations';

const HULO_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoLmNM5UljRqe71drM6lR
Ba5vXrLOcV3GAHkYvnVFQSqdE0avrge/jsD7WdA6x8qQFNRugxQcxDJa2l0+C+BH
SbU9TimGwhA1yusHHfuz9LAXks5IQ48+2e6Pulh7iThXPJUnIKqKZUN5HhL79aaK
vrZKIgSfVhwE5PMPXWZ+Ij5IRf74PLIUn1Er75qhBXlDJ4vF8y8/3owURNC1XiUB
DGElwV/LYNoqAQei4oixe4EAxPGvFi11pgHiGuRxuWckA88y6ZHLt6urfAY9sCkj
kF+2dc2yS3j7lD+SYAaV5LQYYjePP1CYvxCZ7HHRKqthHopxY1hsK2tBtni3f7/c
UwIDAQAB
-----END PUBLIC KEY-----`;

const REVOCATION_URL = process.env.HULO_LICENCE_REVOCATION_URL || 'https://elite.charity/licence/revoked.json';

export interface QuotationsInitOptions extends QuotationsPluginOptions {
    /** JWT licence from huloglobal.com. Without it the plugin runs in the
     *  FREE tier: draft, price and preview quotes only — sending, chasers
     *  and order conversion require a licence (or the 14-day evaluation). */
    licenceKey?: string;
}

let cachedOptions: QuotationsInitOptions = {};
export function getOptions(): QuotationsInitOptions { return cachedOptions; }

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
@VendurePlugin({
    imports: [PluginCommonModule],
    controllers: [QuotationController],
    providers: [QuotationService, QuotationCrons],
    compatibility: '^3.0.0',
})
export class QuotationsPlugin {
    private static revocation: RevocationChecker | null = null;
    private static updateChecker: UpdateChecker | null = null;
    private static heartbeat: Heartbeat | null = null;
    private static licenceStatus: LicenceStatus | null = null;
    private static evalClient: EvaluationClient | null = null;

    static getUpdateChecker() { return QuotationsPlugin.updateChecker; }
    static getPackageVersion() { return PKG_VERSION; }
    static getPackageName() { return PKG_NAME; }
    static getLicenceStatus() { return QuotationsPlugin.licenceStatus; }
    static isLicensed(): boolean { return !!QuotationsPlugin.licenceStatus?.valid; }
    static getEvalState(): EvaluationState | null { return QuotationsPlugin.evalClient?.getState() ?? null; }
    static getEvalInstanceId(): string | null { return QuotationsPlugin.evalClient?.getInstanceId() ?? null; }
    /** Licensed installs AND installs inside the 14-day server-anchored
     *  evaluation window get the full feature set. */
    static hasPremiumAccess(): boolean {
        if (QuotationsPlugin.licenceStatus?.valid) return true;
        const ev = QuotationsPlugin.evalClient?.getState();
        return !!ev?.active;
    }

    private static licenceHost = '';

    /** Verify + apply a licence key at runtime (admin-UI activation).
     *  Identical checks to boot-time verification: signature, pluginId,
     *  domain binding, expiry, revocation list. Only applied when valid. */
    static activateRuntimeLicence(key: string): LicenceStatus {
        const status = verifyLicence({
            licenceKey: key, pluginId: PLUGIN_ID, host: QuotationsPlugin.licenceHost,
            publicKey: HULO_PUBLIC_KEY, revokedIds: QuotationsPlugin.revocation?.getRevokedIds(),
        });
        if (status.valid) {
            QuotationsPlugin.licenceStatus = status;
            QuotationsPlugin.evalClient?.stop();
        }
        return status;
    }

    /** Drop an admin-activated key at runtime: back to unlicensed state
     *  (an env/init key, if any, is re-verified by the caller flow) and
     *  the evaluation clock resumes from wherever the server says it is. */
    static deactivateRuntimeLicence(): void {
        QuotationsPlugin.licenceStatus = {
            valid: false,
            message: 'No licence key configured. The plugin will run in unlicensed (degraded) mode.',
        } as LicenceStatus;
        if (QuotationsPlugin.evalClient) {
            QuotationsPlugin.evalClient.start();
        } else {
            QuotationsPlugin.evalClient = new EvaluationClient({ packageName: PKG_NAME, packageVersion: PKG_VERSION });
            QuotationsPlugin.evalClient.start();
        }
    }

    constructor(private service: QuotationService) {
        this.service.setOptions(cachedOptions);
        // Anonymous aggregates for the (opt-in) evaluation reminder emails —
        // "you sent N invitations during your trial" converts far better
        // than generic copy. Numbers only, never personal data.
        QuotationsPlugin.evalClient?.setStatsProvider(() => this.service.evalStats());
    }

    /** Apply an admin-activated licence key persisted in the DB. Runs
     *  after DI is up; an explicitly configured env/init key wins. */
    async onApplicationBootstrap() {
        if (QuotationsPlugin.isLicensed()) return;
        const stored = await this.service.loadStoredLicenceKey();
        if (stored) {
            const st = QuotationsPlugin.activateRuntimeLicence(stored);
            // eslint-disable-next-line no-console
            if (st.valid) console.log(`[${PKG_NAME}] licence restored from admin activation — ${st.message}`);
        }
    }

    static init(options: QuotationsInitOptions = {}): Type<QuotationsPlugin> {
        cachedOptions = options;
        warnIfIncompatibleVendure({ pluginPackageName: PKG_NAME, pluginPackageVersion: PKG_VERSION, supportedRange: { min: '3.5.0', max: '4.0.0' } });

        if (!QuotationsPlugin.revocation) { QuotationsPlugin.revocation = new RevocationChecker(REVOCATION_URL); QuotationsPlugin.revocation.start(); }
        if (!QuotationsPlugin.updateChecker) { QuotationsPlugin.updateChecker = new UpdateChecker(PKG_NAME, PKG_VERSION); QuotationsPlugin.updateChecker.start(); }

        const host = (options.publicBaseUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        QuotationsPlugin.licenceHost = host;
        QuotationsPlugin.licenceStatus = verifyLicence({
            licenceKey: options.licenceKey, pluginId: PLUGIN_ID, host,
            publicKey: HULO_PUBLIC_KEY, revokedIds: QuotationsPlugin.revocation.getRevokedIds(),
        });
        if (!QuotationsPlugin.licenceStatus.valid) {
            // Unlicensed: start the server-anchored 14-day full-featured
            // evaluation. All premium paths stay enabled while it runs;
            // when it ends the plugin drops to the free tier (configure,
            // preview + test-send only).
            if (!QuotationsPlugin.evalClient) {
                QuotationsPlugin.evalClient = new EvaluationClient({ packageName: PKG_NAME, packageVersion: PKG_VERSION });
                QuotationsPlugin.evalClient.start();
            }
            // eslint-disable-next-line no-console
            console.warn(`[${PKG_NAME}] ${QuotationsPlugin.licenceStatus.message} — running the 14-day FULL-FEATURED evaluation; afterwards the plugin drops to the free tier (draft + preview only — sending, chasers and order conversion pause). Keep it: https://huloglobal.com/vendure-plugins/quotations/`);
        }
        if (!QuotationsPlugin.heartbeat) {
            QuotationsPlugin.heartbeat = new Heartbeat({
                packageName: PKG_NAME, packageVersion: PKG_VERSION,
                licenceKey: options.licenceKey, publicKeyFingerprint: fingerprintPublicKey(HULO_PUBLIC_KEY),
            });
            QuotationsPlugin.heartbeat.start();
        }
        return QuotationsPlugin;
    }

    static uiExtensions = {
        extensionPath: __dirname + '/../ui',
        ngModules: [
            { type: 'lazy' as const, route: 'quotations', ngModuleFileName: 'quotations.module.ts', ngModuleName: 'QuotationsModule' },
            { type: 'shared' as const, ngModuleFileName: 'quotations-nav.module.ts', ngModuleName: 'QuotationsNavModule' },
        ],
    };
}
