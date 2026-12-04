// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { ModuleRef } from '@nestjs/core';
import { Logger, RequestContext } from '@vendure/core';

const loggerCtx = 'Quotations';

/** What Quotations asks a pay-link provider for. Amounts are Vendure minor units of the order's currency. */
export interface QuotePayLinkInput {
    orderCode: string;
    /** Only part of the order total (a deposit or the balance); omitted = what is left to pay on the order. */
    amount?: number;
    currency: string;
    description: string;
    customerEmail?: string;
    returnUrl?: string;
    expiresInHours?: number;
    /** Stable reference for the link, e.g. "Q-2026-0012-D". */
    reference?: string;
    metadata?: Record<string, string | number>;
}

export interface QuotePayLink { url: string; ref: string; expiresAt?: string; provider?: string }

/** A host can plug in any pay-link source with `QuotationsPlugin.init({ payLinks: { create } })`. */
export interface QuotePayLinkProvider {
    create(ctx: RequestContext, input: QuotePayLinkInput): Promise<QuotePayLink>;
}

const PAYMENTS_PACKAGE = '@huloglobal/vendure-plugin-payments';
/** Service classes the HULO Payments package exports that may carry the pay-link API, in order of preference. */
const SERVICE_EXPORTS = ['PayLinkService', 'PaymentsService', 'HuloPaymentsService'];
const METHOD_NAMES = ['createPayLink', 'createPayLinkForOrder'];

/**
 * Finds a pay-link provider at runtime without depending on HULO Payments:
 * the host's own `payLinks` option first, else the HULO Payments for Vendure
 * package when it is installed and its plugin is loaded (its public service
 * `createPayLink(ctx, { orderCode, amount?, … })`). Returns null when neither
 * is there, and Quotations then works exactly as without pay links.
 */
export function resolvePayLinkProvider(moduleRef: ModuleRef | null, hostOption?: QuotePayLinkProvider | null): (QuotePayLinkProvider & { source: string }) | null {
    if (hostOption && typeof hostOption.create === 'function') return { create: (c, i) => hostOption.create(c, i), source: 'host' };
    if (!moduleRef) return null;
    let mod: any;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        mod = require(PAYMENTS_PACKAGE);
    } catch {
        return null;
    }
    for (const name of SERVICE_EXPORTS) {
        const cls = mod?.[name];
        if (typeof cls !== 'function') continue;
        const method = METHOD_NAMES.find(m => typeof cls.prototype?.[m] === 'function');
        if (!method) continue;
        let svc: any;
        try { svc = moduleRef.get(cls, { strict: false }); } catch { svc = null; }
        if (!svc) continue;
        return {
            source: `${PAYMENTS_PACKAGE}:${name}.${method}`,
            async create(ctx, input) {
                const r: any = await svc[method](ctx, input);
                if (r?.errorCode || r?.error) throw new Error(String(r.message || r.error || r.errorCode));
                if (!r?.url) throw new Error('HULO Payments did not return a pay link');
                return { url: String(r.url), ref: String(r.ref || r.reference || r.id || ''), expiresAt: r.expiresAt, provider: r.provider };
            },
        };
    }
    Logger.verbose(`${PAYMENTS_PACKAGE} is installed but exposes no pay-link service; quote pay links are off`, loggerCtx);
    return null;
}
