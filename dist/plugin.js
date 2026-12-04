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
var QuotationsPlugin_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuotationsPlugin = void 0;
exports.getOptions = getOptions;
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
const core_1 = require("@vendure/core");
const vendure_licence_sdk_1 = require("@huloglobal/vendure-licence-sdk");
const quotation_service_1 = require("./quotation.service");
const pro_service_1 = require("./pro.service");
const payment_service_1 = require("./payment.service");
const quotation_controller_1 = require("./quotation.controller");
const crons_1 = require("./crons");
const quote_total_1 = require("./quote-total");
const client_ip_1 = require("./client-ip");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const PKG_VERSION = require('../package.json').version;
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
let cachedOptions = {};
function getOptions() { return cachedOptions; }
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
let QuotationsPlugin = QuotationsPlugin_1 = class QuotationsPlugin {
    static getUpdateChecker() { return QuotationsPlugin_1.updateChecker; }
    static getPackageVersion() { return PKG_VERSION; }
    static getPackageName() { return PKG_NAME; }
    static getLicenceStatus() { return QuotationsPlugin_1.licenceStatus; }
    static isLicensed() { var _a; return !!((_a = QuotationsPlugin_1.licenceStatus) === null || _a === void 0 ? void 0 : _a.valid); }
    static getEvalState() { var _a, _b; return (_b = (_a = QuotationsPlugin_1.evalClient) === null || _a === void 0 ? void 0 : _a.getState()) !== null && _b !== void 0 ? _b : null; }
    static getEvalInstanceId() { var _a, _b; return (_b = (_a = QuotationsPlugin_1.evalClient) === null || _a === void 0 ? void 0 : _a.getInstanceId()) !== null && _b !== void 0 ? _b : null; }
    /** Licensed installs AND installs inside the 14-day server-anchored
     *  evaluation window get the full feature set. */
    static hasPremiumAccess() {
        var _a, _b;
        if ((_a = QuotationsPlugin_1.licenceStatus) === null || _a === void 0 ? void 0 : _a.valid)
            return true;
        const ev = (_b = QuotationsPlugin_1.evalClient) === null || _b === void 0 ? void 0 : _b.getState();
        return !!(ev === null || ev === void 0 ? void 0 : ev.active);
    }
    /** Verify + apply a licence key at runtime (admin-UI activation).
     *  Identical checks to boot-time verification: signature, pluginId,
     *  domain binding, expiry, revocation list. Only applied when valid. */
    static activateRuntimeLicence(key) {
        var _a, _b;
        const status = (0, vendure_licence_sdk_1.verifyLicence)({
            licenceKey: key, pluginId: PLUGIN_ID, host: QuotationsPlugin_1.licenceHost,
            publicKey: HULO_PUBLIC_KEY, revokedIds: (_a = QuotationsPlugin_1.revocation) === null || _a === void 0 ? void 0 : _a.getRevokedIds(),
        });
        if (status.valid) {
            QuotationsPlugin_1.licenceStatus = status;
            QuotationsPlugin_1.activeLicenceKey = key;
            (_b = QuotationsPlugin_1.evalClient) === null || _b === void 0 ? void 0 : _b.stop();
        }
        return status;
    }
    /** Drop an admin-activated key at runtime: back to unlicensed state
     *  (an env/init key, if any, is re-verified by the caller flow) and
     *  the evaluation clock resumes from wherever the server says it is. */
    static deactivateRuntimeLicence() {
        QuotationsPlugin_1.licenceStatus = {
            valid: false,
            message: 'No licence key configured. The plugin will run in unlicensed (degraded) mode.',
        };
        QuotationsPlugin_1.activeLicenceKey = null;
        if (QuotationsPlugin_1.evalClient) {
            QuotationsPlugin_1.evalClient.start();
        }
        else {
            QuotationsPlugin_1.evalClient = new vendure_licence_sdk_1.EvaluationClient({ packageName: PKG_NAME, packageVersion: PKG_VERSION, site: () => QuotationsPlugin_1.licenceHost || null });
            QuotationsPlugin_1.evalClient.start();
        }
    }
    constructor(service, processContext) {
        var _a, _b;
        this.service = service;
        this.processContext = processContext;
        this.service.setOptions(cachedOptions);
        this.service.setPremiumCheck(() => QuotationsPlugin_1.hasPremiumAccess());
        // Anonymous 30-day aggregates for the (opt-in) evaluation reminder
        // emails and the daily heartbeat — "you sent N quotes" converts far
        // better than generic copy, and licensed installs keep reporting so
        // renewal mail can say what the plugin did. Numbers only, never
        // personal data.
        (_a = QuotationsPlugin_1.evalClient) === null || _a === void 0 ? void 0 : _a.setStatsProvider(() => this.service.evalStats());
        (_b = QuotationsPlugin_1.heartbeat) === null || _b === void 0 ? void 0 : _b.setStatsProvider(() => this.service.evalStats());
        // Weekly "what Quotations did for you" report; tier/licence come from
        // this class so the service never has to import it.
        this.service.initDigest({
            tier: () => { var _a; return QuotationsPlugin_1.isLicensed() ? 'paid' : (((_a = QuotationsPlugin_1.getEvalState()) === null || _a === void 0 ? void 0 : _a.active) ? 'trial' : 'free'); },
            licence: () => QuotationsPlugin_1.getLicenceStatus(),
            evalState: () => QuotationsPlugin_1.getEvalState(),
        });
    }
    /** Apply an admin-activated licence key persisted in the DB. Runs
     *  after DI is up; an explicitly configured env/init key wins. Then
     *  starts the weekly report scheduler on the worker. */
    async onApplicationBootstrap() {
        var _a;
        try {
            if (!QuotationsPlugin_1.isLicensed()) {
                const stored = await this.service.loadStoredLicenceKey();
                if (stored) {
                    const st = QuotationsPlugin_1.activateRuntimeLicence(stored);
                    // eslint-disable-next-line no-console
                    if (st.valid)
                        console.log(`[${PKG_NAME}] licence restored from admin activation — ${st.message}`);
                }
            }
        }
        finally {
            if (this.processContext.isWorker && !cachedOptions.disableCron)
                (_a = this.service.digest()) === null || _a === void 0 ? void 0 : _a.start();
        }
    }
    static init(options = {}) {
        cachedOptions = options;
        // A malformed trusted-proxy entry is a configuration error: fail at boot, not per request.
        (0, client_ip_1.resolveClientIpOptions)(options.trustedClientIp);
        (0, vendure_licence_sdk_1.warnIfIncompatibleVendure)({ pluginPackageName: PKG_NAME, pluginPackageVersion: PKG_VERSION, supportedRange: { min: '3.5.0', max: '4.0.0' } });
        if (!QuotationsPlugin_1.revocation) {
            QuotationsPlugin_1.revocation = new vendure_licence_sdk_1.RevocationChecker(REVOCATION_URL);
            QuotationsPlugin_1.revocation.start();
        }
        if (!QuotationsPlugin_1.updateChecker) {
            QuotationsPlugin_1.updateChecker = new vendure_licence_sdk_1.UpdateChecker(PKG_NAME, PKG_VERSION);
            QuotationsPlugin_1.updateChecker.start();
        }
        const host = (options.publicBaseUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        QuotationsPlugin_1.licenceHost = host;
        QuotationsPlugin_1.licenceStatus = (0, vendure_licence_sdk_1.verifyLicence)({
            licenceKey: options.licenceKey, pluginId: PLUGIN_ID, host,
            publicKey: HULO_PUBLIC_KEY, revokedIds: QuotationsPlugin_1.revocation.getRevokedIds(),
        });
        QuotationsPlugin_1.activeLicenceKey = QuotationsPlugin_1.licenceStatus.valid ? (options.licenceKey || null) : null;
        if (!QuotationsPlugin_1.licenceStatus.valid) {
            // Unlicensed: register the install for the 14-day evaluation. All
            // premium paths stay enabled while it runs; when it ends the plugin
            // drops to the free tier (quoting, sending, reminders, pay links).
            if (!QuotationsPlugin_1.evalClient) {
                QuotationsPlugin_1.evalClient = new vendure_licence_sdk_1.EvaluationClient({ packageName: PKG_NAME, packageVersion: PKG_VERSION, site: () => QuotationsPlugin_1.licenceHost || null });
                QuotationsPlugin_1.evalClient.start();
            }
            // eslint-disable-next-line no-console
            console.warn(`[${PKG_NAME}] ${QuotationsPlugin_1.licenceStatus.message} — running in the FREE tier — the 14-day evaluation of the premium features runs from the plugin's admin page, no card needed`);
        }
        if (!QuotationsPlugin_1.heartbeat) {
            QuotationsPlugin_1.heartbeat = new vendure_licence_sdk_1.Heartbeat({
                packageName: PKG_NAME, packageVersion: PKG_VERSION,
                licenceKey: options.licenceKey, publicKeyFingerprint: (0, vendure_licence_sdk_1.fingerprintPublicKey)(HULO_PUBLIC_KEY),
                // Admin-activated and claim-installed keys land after boot; the
                // heartbeat reads the key in force on every ping so usage stats
                // stay attached to the licence instead of "unlicensed".
                licenceKeyProvider: () => QuotationsPlugin_1.activeLicenceKey,
            });
            QuotationsPlugin_1.heartbeat.start();
        }
        return QuotationsPlugin_1;
    }
};
exports.QuotationsPlugin = QuotationsPlugin;
QuotationsPlugin.revocation = null;
QuotationsPlugin.updateChecker = null;
QuotationsPlugin.heartbeat = null;
QuotationsPlugin.licenceStatus = null;
QuotationsPlugin.evalClient = null;
QuotationsPlugin.licenceHost = '';
/** The key currently in force (env/init, admin-activated or claim-installed) — what the heartbeat reports. */
QuotationsPlugin.activeLicenceKey = null;
QuotationsPlugin.uiExtensions = {
    extensionPath: __dirname + '/../ui',
    ngModules: [
        { type: 'lazy', route: 'quotations', ngModuleFileName: 'quotations.module.ts', ngModuleName: 'QuotationsModule' },
        { type: 'shared', ngModuleFileName: 'quotations-nav.module.ts', ngModuleName: 'QuotationsNavModule' },
    ],
};
exports.QuotationsPlugin = QuotationsPlugin = QuotationsPlugin_1 = __decorate([
    (0, core_1.VendurePlugin)({
        imports: [core_1.PluginCommonModule],
        controllers: [quotation_controller_1.QuotationController],
        providers: [quotation_service_1.QuotationService, pro_service_1.QuotationProService, payment_service_1.QuotationPaymentService, crons_1.QuotationCrons],
        exports: [quotation_service_1.QuotationService, pro_service_1.QuotationProService, payment_service_1.QuotationPaymentService],
        // Vendure 3.8+ recalculates draft orders on the way to ArrangingPayment: keep converted quotes at the quoted price.
        configuration: config => {
            config.orderOptions.process = [
                ...(config.orderOptions.process || []),
                (0, quote_total_1.quotedTotalOrderProcess)(injector => injector.get(quotation_service_1.QuotationService)),
            ];
            return config;
        },
        compatibility: '^3.0.0',
    }),
    __metadata("design:paramtypes", [quotation_service_1.QuotationService, core_1.ProcessContext])
], QuotationsPlugin);
//# sourceMappingURL=plugin.js.map