// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import * as crypto from 'crypto';
import * as dns from 'dns';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import { formatMoney } from './pricing';
import { WEBHOOK_EVENTS, WebhookFormat } from './pro-settings';

/**
 * Webhooks and team alerts (premium). Every request carries
 *   X-Hulo-Event, X-Hulo-Delivery, X-Hulo-Timestamp and
 *   X-Hulo-Signature: sha256=HMAC-SHA256(secret, "<timestamp>.<body>")
 * with a secret generated for this install.
 *
 * Only http(s) URLs on public addresses are accepted, on the standard ports,
 * without credentials. The address is checked when the URL is saved and again
 * on every delivery, where the connection itself is pinned to an address that
 * passed the check (a DNS answer that changes between check and connect cannot
 * point a delivery at the private network). Redirects are not followed.
 */

export const WEBHOOK_MAX_ATTEMPTS = 6;
/** Seconds before attempt n+1 (index = attempts made so far). */
export const WEBHOOK_BACKOFF = [0, 60, 300, 1800, 7200, 21600];
export const WEBHOOK_KEEP_DAYS = 30;

/** True for addresses a webhook must never reach: private, loopback, link-local, CGNAT, multicast, reserved, documentation… */
export function isPrivateAddress(ip: string): boolean {
    const v = String(ip || '').trim().replace(/^\[|\]$/g, '');
    if (net.isIPv4(v)) {
        const [a, b, c] = v.split('.').map(Number);
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
        if (a === 198 && (b === 18 || b === 19)) return true;
        if (a === 198 && b === 51 && c === 100) return true;
        if (a === 203 && b === 0 && c === 113) return true;
        if (a >= 224) return true; // multicast + reserved + broadcast
        return false;
    }
    if (net.isIPv6(v)) {
        const s = v.toLowerCase();
        if (s === '::' || s === '::1') return true;
        const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
        if (mapped) return isPrivateAddress(mapped[1]);
        const hextets = expandIPv6(s);
        if (!hextets) return true;
        const h0 = hextets[0];
        if (hextets.slice(0, 5).every(h => h === 0) && hextets[5] === 0xffff) {
            return isPrivateAddress(`${hextets[6] >> 8}.${hextets[6] & 255}.${hextets[7] >> 8}.${hextets[7] & 255}`);
        }
        if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
        if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
        if ((h0 & 0xffc0) === 0xfec0) return true; // site local (deprecated)
        if ((h0 & 0xff00) === 0xff00) return true; // multicast
        if (h0 === 0x2001 && hextets[1] === 0x0db8) return true; // documentation
        if (h0 === 0x0064 && hextets[1] === 0xff9b) return true; // NAT64
        if (h0 === 0x2002) return true; // 6to4 (can embed private v4)
        if (hextets.slice(0, 6).every(h => h === 0)) return true; // IPv4-compatible
        return false;
    }
    return true;
}

function expandIPv6(s: string): number[] | null {
    let str = s;
    const v4 = str.match(/(\d+\.\d+\.\d+\.\d+)$/);
    if (v4) {
        const [a, b, c, d] = v4[1].split('.').map(Number);
        str = str.slice(0, -v4[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const halves = str.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
    const all = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail];
    if (all.length !== 8) return null;
    const out = all.map(h => parseInt(h || '0', 16));
    return out.some(n => !Number.isFinite(n) || n < 0 || n > 0xffff) ? null : out;
}

export type LookupFn = (host: string) => Promise<string[]>;

const defaultLookup: LookupFn = async host => (await dns.promises.lookup(host, { all: true, verbatim: true })).map(a => a.address);

export interface UrlCheck { ok: boolean; url?: string; reason?: string; addresses?: string[] }

/**
 * A webhook URL as stored, or why it is refused: http/https only, no
 * credentials, the standard port, and (unless private addresses are allowed)
 * a host that is, and resolves only to, public addresses.
 */
export async function validateWebhookUrl(raw: string, opts: { allowPrivate?: boolean; lookup?: LookupFn } = {}): Promise<UrlCheck> {
    const bad = (reason: string): UrlCheck => ({ ok: false, reason });
    const str = String(raw || '').trim();
    if (!str || str.length > 500) return bad('That webhook URL is not valid.');
    let u: URL;
    try { u = new URL(str); } catch { return bad('That webhook URL is not valid.'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return bad('Webhook URLs must start with https:// or http://.');
    if (u.username || u.password) return bad('Webhook URLs cannot contain a user name or password.');
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return bad('That webhook URL is not valid.');
    if (opts.allowPrivate) return { ok: true, url: u.toString() };
    if (u.port && !((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80'))) {
        return bad('That webhook URL is not allowed: use the standard port (443 or 80).');
    }
    if (host === 'localhost' || /\.(localhost|local|internal|lan|home|corp|intranet)$/.test(host) || !host.includes('.') && !net.isIP(host)) {
        return bad('Webhook URLs on this server or your private network are not allowed.');
    }
    let addresses: string[];
    if (net.isIP(host)) addresses = [host];
    else {
        try { addresses = await (opts.lookup || defaultLookup)(host); } catch { addresses = []; }
        if (!addresses.length) return bad('That webhook address could not be found (DNS).');
    }
    if (addresses.some(isPrivateAddress)) return bad('Webhook URLs on this server or your private network are not allowed.');
    return { ok: true, url: u.toString(), addresses };
}

/** The signature header value for a body sent at `timestamp` (seconds). */
export function signWebhook(secret: string, body: string, timestamp: number): string {
    return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** Lines in a webhook payload: the first 50 (the delivery log keeps a payload in a TEXT column); `line_count` has them all. */
export const WEBHOOK_MAX_LINES = 50;

/** The quote summary every format is built from. */
export function webhookSummary(q: any, adminUrl: string | null): Record<string, any> {
    const cur = String(q.currency || 'GBP');
    const iso = (v: any) => (v ? new Date(v).toISOString() : null);
    const lines: any[] = Array.isArray(q.lines) ? q.lines : [];
    return {
        id: Number(q.id),
        reference: String(q.reference || ''),
        status: String(q.status || ''),
        channelId: Number(q.channelId || 0),
        customer: {
            name: String(q.customerName || ''), company: String(q.customerCompany || ''), email: String(q.customerEmail || ''),
            vat_number: String(q.customerVatNumber || ''),
        },
        po_number: String(q.poNumber || ''),
        currency: cur,
        total_minor: Number(q.totalPence || 0),
        total: (Number(q.totalPence || 0) / 100).toFixed(2),
        total_formatted: formatMoney(Number(q.totalPence || 0), cur),
        subtotal_minor: Number(q.subTotalPence || 0),
        discount_minor: Number(q.discountPence || 0),
        vat_minor: Number(q.vatPence || 0),
        valid_until: iso(q.validUntil),
        sent_at: iso(q.sentAt),
        paid: !!q.paidAt,
        prepared_by: { name: String(q.preparedByName || ''), email: String(q.preparedByEmail || '') },
        source: reportSource(String(q.requestSource || '')),
        link: adminUrl ? `${adminUrl}?quote=${Number(q.id)}` : null,
        // The store's own systems get both codes: the SKU and the manufacturer part number ('' when none).
        line_count: lines.length,
        lines: lines.slice(0, WEBHOOK_MAX_LINES).map((l: any) => ({
            product_variant_id: l.productVariantId ? Number(l.productVariantId) : null,
            sku: String(l.sku || ''),
            part_number: String(l.partNumber || ''),
            description: String(l.description || '').slice(0, 200),
            quantity: Number(l.quantity || 0),
            unit_minor: Number(l.unitPricePence || 0),
            total_minor: Number(l.totalPence || 0),
        })),
    };
}

/** Where a quote came from, from its request source. */
export function reportSource(raw: string): string {
    if (!raw) return 'manual';
    if (raw === 'form' || raw === 'storefront' || raw === 'business') return 'form';
    if (raw === 'basket' || raw === 'cart') return 'cart';
    if (raw.startsWith('product')) return 'product';
    if (raw === 'calculator') return 'calculator';
    return 'other';
}

export function webhookPayload(format: WebhookFormat, event: string, q: any, detail: string, at: Date, opts: { adminUrl: string | null; site: string; accent?: string }): any {
    const s = webhookSummary(q, opts.adminUrl);
    const label = WEBHOOK_EVENTS[event] || event;
    const who = s.customer.company || s.customer.name || s.customer.email;
    const line = `${label}: quote ${s.reference} for ${who} (${s.total_formatted})`;
    if (format === 'slack') {
        // Slack reads <…> as links and mentions: the customer's own text (a company name from a storefront
        // request) is escaped so it can never become a link in the store's channel.
        const safe = line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return { text: s.link ? `${safe} <${s.link}|Open the quote>` : safe };
    }
    if (format === 'teams') {
        return {
            '@type': 'MessageCard',
            '@context': 'https://schema.org/extensions',
            summary: line,
            themeColor: String(opts.accent || '#1d4ed8').replace(/^#/, '').replace(/[^0-9a-fA-F]/g, '').slice(0, 6) || '1d4ed8',
            title: line,
            text: detail || line,
            potentialAction: s.link ? [{ '@type': 'OpenUri', name: 'Open the quote', targets: [{ os: 'default', uri: s.link }] }] : [],
        };
    }
    return { event, occurred_at: at.toISOString(), site: opts.site, detail, quote: s };
}

export interface DeliveryResult { ok: boolean; code: number; error: string }

/**
 * POST `body` to `url` (no redirects, 10 s), with the connection pinned to an
 * address that passed the public-address check.
 */
export async function deliverWebhook(url: string, body: string, headers: Record<string, string>, opts: { allowPrivate?: boolean; lookup?: LookupFn; timeoutMs?: number } = {}): Promise<DeliveryResult> {
    const check = await validateWebhookUrl(url, opts);
    if (!check.ok) return { ok: false, code: 0, error: check.reason || 'URL refused' };
    const u = new URL(check.url!);
    const pinned = check.addresses?.[0];
    const mod = u.protocol === 'https:' ? https : http;
    return new Promise<DeliveryResult>(resolve => {
        let done = false;
        const finish = (r: DeliveryResult) => { if (!done) { done = true; resolve(r); } };
        const req = mod.request({
            method: 'POST',
            hostname: u.hostname.replace(/^\[|\]$/g, ''),
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: `${u.pathname}${u.search}`,
            headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) },
            servername: net.isIP(u.hostname) ? undefined : u.hostname,
            // Connect to the address that was checked, never a fresh DNS answer.
            lookup: pinned && !opts.allowPrivate
                ? ((_h: string, o: any, cb: any) => {
                    const family = net.isIPv6(pinned) ? 6 : 4;
                    if (o && o.all) cb(null, [{ address: pinned, family }]); else cb(null, pinned, family);
                }) as any
                : undefined,
            timeout: opts.timeoutMs ?? 10_000,
        } as any, res => {
            res.resume();
            const code = Number(res.statusCode || 0);
            finish(code >= 200 && code < 300 ? { ok: true, code, error: '' } : { ok: false, code, error: `HTTP ${code}` });
        });
        req.on('timeout', () => { req.destroy(new Error('timed out')); });
        req.on('error', (e: any) => finish({ ok: false, code: 0, error: String(e?.message || 'request failed').slice(0, 255) }));
        req.end(body);
    });
}
