// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { limitFor, ProSettings } from './pro-settings';

/**
 * Deposits (premium): an accepted quote is paid in two parts, a deposit and
 * then the balance. Deposit + balance = the quoted total exactly, in the
 * quote's minor units. Vendure keeps two decimals for every currency, so for
 * zero-decimal currencies (JPY, KRW …) the deposit is rounded to whole units
 * (a multiple of 100 minor units) and the balance is the rest.
 */

const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);

/** The smallest amount a payment provider can charge in this currency, in Vendure minor units. */
export function currencyStep(currency: string): number {
    return ZERO_DECIMAL.has(String(currency || '').toUpperCase()) ? 100 : 1;
}

/**
 * Split `total` into [deposit, balance]: the deposit is `pct` percent of the
 * total rounded half-up to whole steps of the currency, in integer arithmetic
 * (percent to two decimals, so no floating-point drift); the balance is the
 * rest. [0, total] when no deposit fits (pct out of range, or the rounded
 * deposit is 0 or the whole total).
 */
export function splitDeposit(total: number, pct: number, currency: string): [number, number] {
    const t = Math.floor(Number(total) || 0);
    const bp = Math.round((Number(pct) || 0) * 100); // basis points of a percent: 12.5% → 1250
    if (bp <= 0 || bp >= 10000 || t <= 0) return [0, t];
    const step = currencyStep(currency);
    const num = t * bp; // exact: total < 2^31, bp < 10^4
    const den = 10000 * step;
    const steps = Math.floor((2 * num + den) / (2 * den)); // round half up
    const deposit = steps * step;
    if (deposit <= 0 || deposit >= t) return [0, t];
    return [deposit, t - deposit];
}

export interface DepositOverride { overrideMode: '' | 'none' | 'pct'; overridePct: number }

/**
 * The deposit percentage for a quote: its own override ("none" or a
 * percentage), else the setting when the quote's total is above the
 * threshold for its currency (or no threshold is set). 0 = no deposit.
 */
export function depositPctFor(q: { totalPence: unknown; currency: unknown }, s: ProSettings, o?: DepositOverride | null): number {
    if (o?.overrideMode === 'none') return 0;
    if (o?.overrideMode === 'pct') return Number(o.overridePct) || 0;
    if (!(s.depositPct > 0)) return 0;
    if (s.depositAbove.trim()) {
        const limit = limitFor(s.depositAbove, String(q.currency || ''));
        if (limit === null || Number(q.totalPence) <= limit) return 0;
    }
    return s.depositPct;
}
