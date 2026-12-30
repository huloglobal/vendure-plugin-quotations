// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Settings for the premium features: deposits, discount approval, follow-up
 * sequences and webhooks. Stored as one JSON value in the plugin's prefs
 * table (`pro.settings`), separate from the per-channel quote settings.
 *
 * Amount limits ("GBP 5000, EUR 6000, 7000") are kept as typed and read per
 * currency: an entry for the quote's currency applies in that currency; a
 * bare number applies to every other currency, in that currency's own units.
 * Amounts in different currencies are never compared or converted.
 */

export const MAX_FOLLOWUPS = 3;
export const MAX_WEBHOOKS = 5;
export const WEBHOOK_FORMATS = ['json', 'slack', 'teams'] as const;
export type WebhookFormat = typeof WEBHOOK_FORMATS[number];

/** Webhook event → label. The keys are the event names subscribers see. */
export const WEBHOOK_EVENTS: Record<string, string> = {
    request_created: 'Request created',
    quote_sent: 'Quote sent',
    quote_opened: 'Opened by the customer',
    quote_accepted: 'Accepted',
    quote_declined: 'Declined',
    quote_paid: 'Paid',
    quote_expired: 'Expired',
    quote_converted: 'Converted to an order',
    approval_requested: 'Discount approval requested',
    quote_expiry_offer: 'Last-chance price offered',
};

/** Trail entry type → webhook event (approval entries are told apart by their text). */
export const TRAIL_TO_WEBHOOK: Record<string, string> = {
    requested: 'request_created',
    sent: 'quote_sent',
    viewed: 'quote_opened',
    accepted: 'quote_accepted',
    declined: 'quote_declined',
    paid: 'quote_paid',
    expired: 'quote_expired',
    converted: 'quote_converted',
    // Only offers that went out (skipped and failed ones have their own trail types).
    expiry_offer: 'quote_expiry_offer',
};

export interface FollowUpStep { enabled: boolean; days: number; subject: string; body: string }
export interface WebhookConfig { id: string; url: string; format: WebhookFormat; events: string[]; enabled: boolean }

export interface ProSettings {
    /** Deposit taken on acceptance, percent of the total (0 = off). */
    depositPct: number;
    /** Only quotes above this total take a deposit ("" = every quote). */
    depositAbove: string;
    /** Approval is needed when the discount off list is over this percent (0 = no limit). */
    approvalMaxPct: number;
    approvalMaxAmount: string;
    /** Approval is needed when the quote total is over this. */
    approvalAbove: string;
    /** Administrator e-mail addresses who may approve; empty = any SuperAdmin. */
    approvers: string[];
    /** Let the preparer approve their own quote when they are the only approver. */
    approvalSelfSole: boolean;
    followups: FollowUpStep[];
    /** ISO time follow-ups were first switched on: older quotes never get them. */
    followupsSince: string;
    webhooks: WebhookConfig[];
}

export function defaultProSettings(): ProSettings {
    const samples: Array<[number, string, string]> = [
        [3, 'Any questions about quotation {{reference}}?',
            'Hi {{customerName}},\n\nI wanted to check that quotation {{reference}} for {{total}} reached you and answers what you needed. You can view and accept it here:\n\n{{quoteUrl}}\n\nIf anything needs changing, just reply to this e-mail.\n\nBest regards,\n{{staffName}}'],
        [7, 'Quotation {{reference}}: still the right fit?',
            'Hi {{customerName}},\n\nJust following up on quotation {{reference}} for {{total}}. It is valid until {{validUntil}}:\n\n{{quoteUrl}}\n\nHappy to adjust quantities or timing if that helps.\n\nBest regards,\n{{staffName}}'],
        [14, 'Last call for quotation {{reference}}',
            'Hi {{customerName}},\n\nA final note about quotation {{reference}} for {{total}}, valid until {{validUntil}}:\n\n{{quoteUrl}}\n\nIf the timing is not right, reply and we will keep it on file.\n\nBest regards,\n{{staffName}}'],
    ];
    return {
        depositPct: 0,
        depositAbove: '',
        approvalMaxPct: 0,
        approvalMaxAmount: '',
        approvalAbove: '',
        approvers: [],
        approvalSelfSole: false,
        followups: samples.map(([days, subject, body]) => ({ enabled: false, days, subject, body })),
        followupsSince: '',
        webhooks: [],
    };
}

export function pct(v: unknown): number {
    const n = Number(String(v ?? '').replace(',', '.'));
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, Math.round(n * 100) / 100));
}

/** "5,000.50" / "5000.5" → minor units (Vendure keeps two decimals for every currency); null when not a number. */
export function toMinor(amount: string): number | null {
    const s = String(amount).replace(/[\s,]/g, '');
    if (!/^\d+(\.\d{0,2})?$/.test(s)) return null;
    const [whole, frac = ''] = s.split('.');
    return Number(whole) * 100 + Number((frac + '00').slice(0, 2));
}

/**
 * Normalise an amount-limit list: "gbp 5,000.50; 300 eur, 70" → "EUR 300, GBP 5000.50, 70".
 * Entries that are not a currency code and a non-negative amount (or a bare amount) are dropped.
 */
export function normaliseLimits(raw: unknown): string {
    const out = new Map<string, string>();
    let bare: string | null = null;
    const parts = String(raw ?? '').split(/[;\n]+|,(?=\s*[A-Za-z]{3}\b)|,\s+(?=\d)/);
    for (const p of parts) {
        const part = p.trim();
        if (!part) continue;
        let code = '';
        let num = '';
        let m: RegExpMatchArray | null;
        if ((m = part.match(/^([A-Za-z]{3})\s*([0-9][0-9.,\s]*)$/))) { code = m[1].toUpperCase(); num = m[2]; }
        else if ((m = part.match(/^([0-9][0-9.,\s]*)\s*([A-Za-z]{3})$/))) { code = m[2].toUpperCase(); num = m[1]; }
        else if (/^[0-9][0-9.,\s]*$/.test(part)) num = part;
        else continue;
        const minor = toMinor(num);
        if (minor === null) continue;
        const dec = `${Math.floor(minor / 100)}${minor % 100 ? '.' + String(minor % 100).padStart(2, '0') : ''}`;
        if (code) out.set(code, `${code} ${dec}`); else bare = dec;
    }
    const list = [...out.keys()].sort().map(k => out.get(k)!);
    if (bare !== null) list.push(bare);
    return list.join(', ');
}

/** The limit for `currency` in minor units, or null when the list has none for it. */
export function limitFor(list: string, currency: string): number | null {
    const cur = String(currency || '').toUpperCase();
    let bare: number | null = null;
    for (const entry of normaliseLimits(list).split(',').map(s => s.trim()).filter(Boolean)) {
        const m = entry.match(/^([A-Z]{3}) (.+)$/);
        if (m) { if (m[1] === cur) return toMinor(m[2]); }
        else bare = toMinor(entry);
    }
    return bare;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeFollowups(raw: unknown): FollowUpStep[] {
    const arr = Array.isArray(raw) ? raw : [];
    const out: FollowUpStep[] = [];
    for (let i = 0; i < MAX_FOLLOWUPS; i++) {
        const s: any = arr[i] && typeof arr[i] === 'object' ? arr[i] : {};
        out.push({
            enabled: !!s.enabled,
            days: Math.max(1, Math.min(365, Math.floor(Number(s.days) || 1))),
            subject: String(s.subject ?? '').replace(/[\r\n]+/g, ' ').slice(0, 300),
            body: String(s.body ?? '').slice(0, 5000),
        });
    }
    // Enabled steps first, then by days.
    return out.sort((a, b) => (Number(b.enabled) - Number(a.enabled)) || (a.days - b.days));
}

/**
 * The stored settings merged over the defaults, every field clamped. Webhook
 * URLs are NOT checked here (that needs DNS, see webhooks.ts validateWebhookUrl);
 * `sanitizeProSettings` keeps them only as well-formed strings.
 */
export function sanitizeProSettings(raw: any, previous?: ProSettings): ProSettings {
    const d = defaultProSettings();
    const r = raw && typeof raw === 'object' ? raw : {};
    const pick = <K extends keyof ProSettings>(k: K): any => (k in r ? r[k] : previous ? previous[k] : d[k]);
    const followups = sanitizeFollowups(pick('followups'));
    let since = String(pick('followupsSince') || '');
    if (followups.some(s => s.enabled && s.subject.trim() && s.body.trim()) && !since) since = new Date().toISOString();
    const hooks = Array.isArray(pick('webhooks')) ? pick('webhooks') : [];
    return {
        depositPct: pct(pick('depositPct')),
        depositAbove: normaliseLimits(pick('depositAbove')),
        approvalMaxPct: pct(pick('approvalMaxPct')),
        approvalMaxAmount: normaliseLimits(pick('approvalMaxAmount')),
        approvalAbove: normaliseLimits(pick('approvalAbove')),
        approvers: [...new Set((Array.isArray(pick('approvers')) ? pick('approvers') : String(pick('approvers') || '').split(/[\s,;]+/))
            .map((e: any) => String(e || '').trim().toLowerCase()).filter((e: string) => EMAIL.test(e) && e.length <= 190))].slice(0, 50) as string[],
        approvalSelfSole: !!pick('approvalSelfSole'),
        followups,
        followupsSince: since,
        webhooks: hooks.slice(0, MAX_WEBHOOKS).filter((h: any) => h && typeof h === 'object' && typeof h.url === 'string' && h.url.trim())
            .map((h: any) => ({
                id: /^[a-z0-9]{8,16}$/.test(String(h.id || '')) ? String(h.id) : randomId(),
                url: String(h.url).trim().slice(0, 500),
                format: (WEBHOOK_FORMATS as readonly string[]).includes(h.format) ? h.format : 'json',
                events: [...new Set((Array.isArray(h.events) ? h.events : []).map(String).filter((e: string) => e in WEBHOOK_EVENTS))] as string[],
                enabled: h.enabled !== false,
            })),
    };
}

function randomId(): string {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('crypto').randomBytes(6).toString('hex');
}

/** The enabled follow-up steps, numbered 1-3 by their slot, in ascending order of days. */
export function activeSteps(s: ProSettings): Array<FollowUpStep & { n: number }> {
    return s.followups
        .map((f, i) => ({ ...f, n: i + 1 }))
        .filter(f => f.enabled && f.subject.trim() && f.body.trim())
        .sort((a, b) => a.days - b.days);
}
