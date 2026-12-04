// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { ipInList, normaliseIp, requestClientIp, resolveClientIpOptions } from '../src/client-ip';

const relayed = (headers: Record<string, string>, peer = '127.0.0.1', ip = '127.0.0.1') => ({ headers, ip, socket: { remoteAddress: peer } });

describe('requestClientIp (POST /quotations/request)', () => {
    const opts = { secret: 's3cret' };
    it('default (no secret configured): the header is ignored, req.ip wins', () => {
        expect(requestClientIp(relayed({ 'x-real-client-ip': '203.0.113.7', 'x-quotations-proxy': 's3cret' }))).toBe('127.0.0.1');
    });
    it('trusts the relayed address only with the matching secret', () => {
        expect(requestClientIp(relayed({ 'x-real-client-ip': '203.0.113.7', 'x-quotations-proxy': 's3cret' }), opts)).toBe('203.0.113.7');
        expect(requestClientIp(relayed({ 'x-real-client-ip': '203.0.113.7', 'x-quotations-proxy': 'wrong' }), opts)).toBe('127.0.0.1');
        expect(requestClientIp(relayed({ 'x-real-client-ip': '203.0.113.7' }), opts)).toBe('127.0.0.1');
    });
    it('custom header names (reusing Checkout Guard’s secret header)', () => {
        const o = { secret: 'abc', secretHeader: 'X-Checkout-Guard-Proxy' };
        expect(requestClientIp(relayed({ 'x-real-client-ip': '2001:db8::5', 'x-checkout-guard-proxy': 'abc' }), o)).toBe('2001:db8::5');
        expect(requestClientIp(relayed({ 'x-real-client-ip': '2001:db8::5', 'x-quotations-proxy': 'abc' }), o)).toBe('127.0.0.1');
    });
    it('with trustedProxies, the relay must also come from a listed peer', () => {
        const o = { secret: 's3cret', trustedProxies: ['127.0.0.1', '::1', '10.0.0.0/8'] };
        const h = { 'x-real-client-ip': '198.51.100.4', 'x-quotations-proxy': 's3cret' };
        expect(requestClientIp(relayed(h, '::ffff:10.1.2.3'), o)).toBe('198.51.100.4');
        expect(requestClientIp(relayed(h, '192.0.2.50', '192.0.2.50'), o)).toBe('192.0.2.50');
    });
    it('a malformed relayed address falls back to req.ip', () => {
        expect(requestClientIp(relayed({ 'x-real-client-ip': 'not-an-ip', 'x-quotations-proxy': 's3cret' }), opts)).toBe('127.0.0.1');
    });
    it('rejects bad trusted proxy entries at boot', () => {
        expect(() => resolveClientIpOptions({ trustedProxies: ['nope'] })).toThrow(/not an IPv4\/IPv6/);
    });
    it('normalises and matches addresses', () => {
        expect(normaliseIp('::ffff:1.2.3.4')).toBe('1.2.3.4');
        expect(normaliseIp('[2001:db8::1]')).toBe('2001:db8::1');
        expect(normaliseIp('1.2.3.4:443')).toBe('1.2.3.4');
        expect(ipInList('173.245.49.1', ['173.245.48.0/20'])).toBe(true);
        expect(ipInList('2400:cb00::1', ['2400:cb00::/32'])).toBe(true);
        expect(ipInList('8.8.8.8', ['173.245.48.0/20'])).toBe(false);
    });
});
