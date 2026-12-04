// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { timingSafeEqual } from 'crypto';
import { isIP } from 'net';

/**
 * Trusting a storefront's server-side relay for the shopper's address.
 *
 * A storefront that posts quote requests from its own server (a Qwik
 * `server$`, a Next.js route, a PHP form handler) reaches the API from one
 * address, so every visitor would share one per-IP rate-limit bucket. The
 * relay can pass the visitor's address in `x-real-client-ip`, but any client
 * can set that header, so it is believed only when the request also carries
 * a shared secret (`x-quotations-proxy` by default, the same pattern as HULO
 * Checkout Guard's `x-checkout-guard-proxy`) and, when `trustedProxies` is
 * set, only from one of those socket peers. Off unless a secret is configured.
 */
export interface QuotationsTrustedClientIpOptions {
    /** The shared secret the relay sends. Without one the client-IP header is never trusted. */
    secret?: string;
    /** Header carrying the visitor's address. Default `x-real-client-ip`. */
    header?: string;
    /** Header carrying the secret. Default `x-quotations-proxy`. */
    secretHeader?: string;
    /**
     * Optional extra check: the socket peers (IPv4/IPv6, plain or CIDR) the
     * relayed request may arrive from (your reverse proxies). Unset: any peer
     * that presents the secret.
     */
    trustedProxies?: string[];
}

export const DEFAULT_CLIENT_IP_HEADER = 'x-real-client-ip';
export const DEFAULT_CLIENT_IP_SECRET_HEADER = 'x-quotations-proxy';

export interface ClientIpRequest {
    headers: Record<string, string | string[] | undefined>;
    ip?: string;
    socket?: { remoteAddress?: string } | null;
}

function headerValue(headers: ClientIpRequest['headers'], name: string): string | undefined {
    const raw = headers?.[name];
    if (Array.isArray(raw)) return raw[0];
    return typeof raw === 'string' ? raw : undefined;
}

/** Trims, strips IPv6 brackets, `::ffff:` and an IPv4 `:port`; `null` unless a valid address remains. */
export function normaliseIp(candidate: string | null | undefined): string | null {
    if (!candidate) return null;
    let v = String(candidate).trim();
    if (!v) return null;
    if (v.startsWith('[')) {
        const close = v.indexOf(']');
        v = close > 0 ? v.slice(1, close) : v.slice(1);
    }
    if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(v)) v = v.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(v)) v = v.slice(0, v.lastIndexOf(':'));
    return isIP(v) ? v : null;
}

const V6_ALL_ONES = (BigInt(1) << BigInt(128)) - BigInt(1);
const V4_MAPPED = BigInt(0xffff) << BigInt(32);

function ipToBigInt(ip: string): bigint | null {
    const version = isIP(ip);
    if (version === 4) {
        const p = ip.split('.').map(Number);
        return V4_MAPPED | (BigInt(p[0]) << BigInt(24)) | (BigInt(p[1]) << BigInt(16)) | (BigInt(p[2]) << BigInt(8)) | BigInt(p[3]);
    }
    if (version !== 6) return null;
    let s = ip;
    const embedded = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
    if (embedded) {
        const p = embedded[2].split('.').map(Number);
        s = `${embedded[1]}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
    }
    const parts = s.split('::');
    if (parts.length > 2) return null;
    const head = parts[0] ? parts[0].split(':') : [];
    const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
    const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
    if (fill < 0) return null;
    const groups = [...head, ...new Array(fill).fill('0'), ...tail];
    if (groups.length !== 8) return null;
    let out = BigInt(0);
    for (const g of groups) {
        const n = parseInt(g, 16);
        if (!Number.isFinite(n) || n < 0 || n > 0xffff) return null;
        out = (out << BigInt(16)) | BigInt(n);
    }
    return out;
}

interface Cidr { network: bigint; mask: bigint }

export function parseCidr(entry: string): Cidr | null {
    const raw = String(entry || '').trim();
    if (!raw) return null;
    const slash = raw.lastIndexOf('/');
    const ip = normaliseIp(slash >= 0 ? raw.slice(0, slash) : raw);
    if (!ip) return null;
    const maxBits = isIP(ip) === 4 ? 32 : 128;
    let prefix = maxBits;
    if (slash >= 0) {
        const p = raw.slice(slash + 1);
        if (!/^\d{1,3}$/.test(p)) return null;
        prefix = Number(p);
        if (prefix > maxBits) return null;
    }
    const bits = ipToBigInt(ip);
    if (bits === null) return null;
    const length = maxBits === 32 ? prefix + 96 : prefix;
    const mask = length === 0 ? BigInt(0) : V6_ALL_ONES ^ ((BigInt(1) << BigInt(128 - length)) - BigInt(1));
    return { network: bits & mask, mask };
}

export function ipInList(ip: string | null | undefined, list: string[]): boolean {
    const norm = normaliseIp(ip);
    const bits = norm ? ipToBigInt(norm) : null;
    if (bits === null) return false;
    return list.map(parseCidr).some(c => !!c && (bits & c.mask) === c.network);
}

function secretsMatch(presented: string, expected: string): boolean {
    const a = Buffer.from(presented, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
}

/** Validates the options once (bad proxy entries fail at boot, not per request). */
export function resolveClientIpOptions(opts?: QuotationsTrustedClientIpOptions) {
    const trustedProxies = (opts?.trustedProxies || []).map(s => String(s).trim()).filter(Boolean);
    for (const e of trustedProxies) {
        if (!parseCidr(e)) throw new Error(`QuotationsPlugin trustedClientIp.trustedProxies: "${e}" is not an IPv4/IPv6 address or CIDR`);
    }
    return {
        secret: String(opts?.secret || '').trim(),
        header: (opts?.header || DEFAULT_CLIENT_IP_HEADER).trim().toLowerCase(),
        secretHeader: (opts?.secretHeader || DEFAULT_CLIENT_IP_SECRET_HEADER).trim().toLowerCase(),
        trustedProxies,
    };
}

/**
 * The visitor's address for a public request: the relayed header when the
 * relay proved itself (secret matches and, if configured, the peer is a
 * trusted proxy), else `req.ip` (Express applies the host's `trust proxy`),
 * else the socket peer. `null` when nothing usable is present.
 */
export function requestClientIp(req: ClientIpRequest | null | undefined, opts?: QuotationsTrustedClientIpOptions): string | null {
    if (!req) return null;
    const o = resolveClientIpOptions(opts);
    if (o.secret) {
        const presented = headerValue(req.headers, o.secretHeader);
        const peerOk = !o.trustedProxies.length || ipInList(req.socket?.remoteAddress, o.trustedProxies);
        if (presented && peerOk && secretsMatch(presented, o.secret)) {
            const relayed = normaliseIp(headerValue(req.headers, o.header));
            if (relayed) return relayed;
        }
    }
    return normaliseIp(req.ip) || normaliseIp(req.socket?.remoteAddress);
}
